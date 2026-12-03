package io.mrta.simulator.knowledge;

import io.mrta.simulator.common.tenancy.EnvKey;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.domain.Limit;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

interface KnowledgeArticleRepository extends JpaRepository<KnowledgeArticle, EnvKey> {

    Optional<KnowledgeArticle> findByEnvironmentIdAndId(UUID environmentId, String id);

    /**
     * Legacy list query: q matches title, symptoms or category (case-insensitive, like
     * SQLite's LIKE); optional exact category; optional "only my bookmarks". Ordered by
     * KB number.
     */
    @Query("""
            select a from KnowledgeArticle a
            where a.environmentId = :env
              and (:q is null or lower(a.title) like :q or lower(a.symptoms) like :q or lower(a.category) like :q)
              and (:category is null or a.category = :category)
              and (:bookmarkedBy is null or exists (
                    select 1 from ArticleBookmark b
                    where b.environmentId = a.environmentId and b.articleId = a.id and b.operatorId = :bookmarkedBy))
            order by a.articleId""")
    List<KnowledgeArticle> search(UUID env, String q, String category, String bookmarkedBy, Limit limit);
}
