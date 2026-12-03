package io.mrta.simulator.knowledge;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.tenancy.EnvironmentCounters;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketKnowledgeLink;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.List;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/** The ticket side of knowledgeService.ts: linking articles to tickets and turning a resolved ticket into a draft. */
@Service
@Transactional
public class TicketArticleService {

    private final Db db;
    private final KnowledgeArticleRepository articles;
    private final EnvironmentCounters counters;
    private final SimAuditService audit;
    private final ObjectMapper mapper;

    public TicketArticleService(Db db, KnowledgeArticleRepository articles, EnvironmentCounters counters, SimAuditService audit, ObjectMapper mapper) {
        this.db = db;
        this.articles = articles;
        this.counters = counters;
        this.audit = audit;
        this.mapper = mapper;
    }

    private static String iso(Instant t) {
        return t == null ? null : JsonConfig.JS_ISO.format(t);
    }

    /** The legacy Prisma row of an article ({@code isDraft}, not {@code draft}). */
    public ObjectNode row(KnowledgeArticle a) {
        return mapper.createObjectNode().put("id", a.getId()).put("articleId", a.getArticleId()).put("title", a.getTitle()).put("category", a.getCategory())
                .put("symptoms", a.getSymptoms()).put("prerequisites", a.getPrerequisites()).put("procedure", a.getProcedure()).put("commands", a.getCommands())
                .put("expectedResults", a.getExpectedResults()).put("alternatives", a.getAlternatives()).put("escalationCriteria", a.getEscalationCriteria())
                .put("isDraft", a.isDraft()).put("lastUpdated", iso(a.getLastUpdated())).put("createdAt", iso(a.getCreatedAt()));
    }

    public KnowledgeArticle article(String id) {
        return id == null ? null : db.find(KnowledgeArticle.class, id);
    }

    public TicketKnowledgeLink link(String ticketId, String articleId, SimActor actor) {
        if (db.count("select count(l) from TicketKnowledgeLink l where l.environmentId = :env and l.ticketId = :t and l.articleId = :a", "t", ticketId, "a", articleId) > 0) {
            throw ApiException.status(400, "This article is already linked to this ticket.");
        }
        KnowledgeArticle a = article(articleId);
        if (a == null || db.find(Ticket.class, ticketId) == null) throw ApiException.status(400, "Ticket or article not found.");
        TicketKnowledgeLink link = db.persist(new TicketKnowledgeLink(Db.env(), Ids.newId()).setTicketId(ticketId).setArticleId(articleId));
        audit.log(actor, "LINK_KB_ARTICLE", "Ticket", ticketId, "Linked " + a.getArticleId() + ": " + a.getTitle());
        db.flush();
        return link;
    }

    public void unlink(String ticketId, String articleId, SimActor actor) {
        TicketKnowledgeLink link = db.first("from TicketKnowledgeLink l where l.environmentId = :env and l.ticketId = :t and l.articleId = :a", TicketKnowledgeLink.class,
                "t", ticketId, "a", articleId).orElseThrow(() -> ApiException.status(404, "That article isn't linked to this ticket."));
        db.remove(link);
        audit.log(actor, "UNLINK_KB_ARTICLE", "Ticket", ticketId, articleId);
        db.flush();
    }

    /** Pre-fills a new draft KB article from a resolved ticket's own description and resolution notes. */
    public KnowledgeArticle convertTicketToDraftArticle(String ticketId, SimActor actor) {
        Ticket t = db.find(Ticket.class, ticketId);
        if (t == null) throw ApiException.status(400, "Ticket not found.");
        if (!List.of("RESOLVED", "CLOSED").contains(t.getStatus())) throw ApiException.status(400, "Only resolved or closed tickets can be converted into a draft article.");
        long n = counters.next(Db.env(), "KB", KnowledgeService.KB_SEED_SQL);
        String steps = db.list("from TicketActivity a where a.environmentId = :env and a.ticketId = :t order by a.timestamp, a.id", TicketActivity.class, "t", ticketId)
                .stream().map(a -> "- " + a.getAction().replace("_", " ") + (a.getDetails() != null && !a.getDetails().isEmpty() ? ": " + a.getDetails() : ""))
                .collect(Collectors.joining("\n"));
        KnowledgeArticle a = new KnowledgeArticle(Db.env(), Ids.newId(), "KB%04d".formatted(n), "Draft: " + t.getShortDescription(), t.getCategory(), t.getDescription(),
                (t.getResolutionNotes() != null ? t.getResolutionNotes() : "(resolution notes not recorded)") + "\n\nActivity log from " + t.getNumber() + ":\n" + steps);
        a.setDraft(true);
        articles.save(a);
        db.persist(new TicketKnowledgeLink(Db.env(), Ids.newId()).setTicketId(ticketId).setArticleId(a.getId()));
        audit.log(actor, "CONVERT_TICKET_TO_KB_DRAFT", "Ticket", ticketId, "Created draft " + a.getArticleId() + " from " + t.getNumber());
        db.flush();
        return a;
    }
}
