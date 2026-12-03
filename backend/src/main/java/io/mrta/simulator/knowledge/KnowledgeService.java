package io.mrta.simulator.knowledge;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.EnvironmentCounters;
import io.mrta.simulator.knowledge.KnowledgeDtos.ArticleDetailView;
import io.mrta.simulator.knowledge.KnowledgeDtos.ArticleView;
import io.mrta.simulator.knowledge.KnowledgeDtos.CreateArticle;
import io.mrta.simulator.knowledge.KnowledgeDtos.UpdateArticle;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import java.util.function.Consumer;
import org.springframework.data.domain.Limit;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Knowledge Base, ported from src/server/services/knowledgeService.ts and the
 * /api/articles routes. Every operation is confined to the actor's environment and audited
 * with the legacy action names.
 */
@Service
public class KnowledgeService {

    static final int LIST_LIMIT = 500;
    static final String KB_SEED_SQL = """
            SELECT coalesce(max(substring(article_id from 3)::bigint), 0) FROM knowledge_article
            WHERE environment_id = ? AND article_id ~ '^KB[0-9]+$'""";

    private final KnowledgeArticleRepository articles;
    private final ArticleBookmarkRepository bookmarks;
    private final EnvironmentCounters counters;
    private final SimAuditService audit;
    private final SimSessionService sessions;

    public KnowledgeService(KnowledgeArticleRepository articles, ArticleBookmarkRepository bookmarks,
            EnvironmentCounters counters, SimAuditService audit, SimSessionService sessions) {
        this.articles = articles;
        this.bookmarks = bookmarks;
        this.counters = counters;
        this.audit = audit;
        this.sessions = sessions;
    }

    @Transactional(readOnly = true)
    public List<ArticleView> list(SimActor actor, String q, String category, boolean bookmarkedOnly) {
        String pattern = q == null || q.isBlank() ? null : "%" + escapeLike(q.trim().toLowerCase(Locale.ROOT)) + "%";
        String cat = category == null || category.isBlank() ? null : category;
        Set<String> mine = new HashSet<>(bookmarks.bookmarkedArticleIds(actor.environmentId(), actor.id()));
        return articles.search(actor.environmentId(), pattern, cat, bookmarkedOnly ? actor.id() : null, Limit.of(LIST_LIMIT))
                .stream().map(a -> ArticleView.of(a, mine.contains(a.getId()))).toList();
    }

    @Transactional(readOnly = true)
    public ArticleDetailView get(SimActor actor, String id) {
        KnowledgeArticle a = require(actor, id);
        boolean bookmarked = bookmarks.findByEnvironmentIdAndOperatorIdAndArticleId(actor.environmentId(), actor.id(), id).isPresent();
        return new ArticleDetailView(KnowledgeDtos.ArticleDetail.of(ArticleView.of(a, bookmarked), List.of()));
    }

    @Transactional
    public ArticleView create(SimActor actor, CreateArticle in) {
        sessions.requireAdmin(actor, "create knowledge article");
        long n = counters.next(actor.environmentId(), "KB", KB_SEED_SQL);
        KnowledgeArticle a = new KnowledgeArticle(actor.environmentId(), Ids.newId(), "KB%04d".formatted(n), in.title(),
                in.category(), in.symptoms(), in.procedure());
        a.setPrerequisites(in.prerequisites());
        a.setCommands(in.commands());
        a.setExpectedResults(in.expectedResults());
        a.setAlternatives(in.alternatives());
        a.setEscalationCriteria(in.escalationCriteria());
        a.setDraft(Boolean.TRUE.equals(in.isDraft()));
        articles.save(a);
        audit.log(actor, "CREATE_KB_ARTICLE", "KnowledgeArticle", a.getId(), a.getArticleId() + ": " + a.getTitle());
        return ArticleView.of(a, false);
    }

    @Transactional
    public ArticleView update(SimActor actor, String id, UpdateArticle in) {
        sessions.requireAdmin(actor, "update knowledge article");
        KnowledgeArticle a = require(actor, id);
        required(in.title(), "title", a::setTitle);
        required(in.category(), "category", a::setCategory);
        required(in.symptoms(), "symptoms", a::setSymptoms);
        required(in.procedure(), "procedure", a::setProcedure);
        optional(in.prerequisites(), a::setPrerequisites);
        optional(in.commands(), a::setCommands);
        optional(in.expectedResults(), a::setExpectedResults);
        optional(in.alternatives(), a::setAlternatives);
        optional(in.escalationCriteria(), a::setEscalationCriteria);
        if (in.isDraft() != null) {
            a.setDraft(in.isDraft().orElse(false));
        }
        a.touch();
        audit.log(actor, "UPDATE_KB_ARTICLE", "KnowledgeArticle", id, a.getArticleId());
        boolean bookmarked = bookmarks.findByEnvironmentIdAndOperatorIdAndArticleId(actor.environmentId(), actor.id(), id).isPresent();
        return ArticleView.of(a, bookmarked);
    }

    @Transactional
    public void delete(SimActor actor, String id) {
        sessions.requireAdmin(actor, "delete knowledge article");
        KnowledgeArticle a = require(actor, id);
        bookmarks.deleteByArticle(actor.environmentId(), id);
        articles.delete(a);
        audit.log(actor, "DELETE_KB_ARTICLE", "KnowledgeArticle", id, a.getArticleId() + ": " + a.getTitle());
    }

    /** Toggles the actor's own bookmark (not audited, as in the legacy app). */
    @Transactional
    public boolean toggleBookmark(SimActor actor, String articleId) {
        require(actor, articleId);
        Optional<ArticleBookmark> existing = bookmarks.findByEnvironmentIdAndOperatorIdAndArticleId(actor.environmentId(), actor.id(), articleId);
        if (existing.isPresent()) {
            bookmarks.delete(existing.get());
            return false;
        }
        bookmarks.save(new ArticleBookmark(actor.environmentId(), Ids.newId(), actor.id(), articleId));
        return true;
    }

    private KnowledgeArticle require(SimActor actor, String id) {
        return articles.findByEnvironmentIdAndId(actor.environmentId(), id).orElseThrow(() -> ApiException.notFound("Article"));
    }

    private static void required(Optional<String> v, String field, Consumer<String> set) {
        if (v == null) {
            return;
        }
        String value = v.orElse(null);
        if (value == null || value.isBlank()) {
            throw ApiException.badRequest("validation_failed", field + " must not be blank");
        }
        set.accept(value);
    }

    private static void optional(Optional<String> v, Consumer<String> set) {
        if (v != null) {
            set.accept(v.orElse(null));
        }
    }

    private static String escapeLike(String s) {
        return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
    }
}
