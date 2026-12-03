package io.mrta.simulator.knowledge;

import io.mrta.simulator.common.tenancy.EnvKey;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;

interface ArticleBookmarkRepository extends JpaRepository<ArticleBookmark, EnvKey> {

    Optional<ArticleBookmark> findByEnvironmentIdAndOperatorIdAndArticleId(UUID env, String operatorId, String articleId);

    @Query("select b.articleId from ArticleBookmark b where b.environmentId = ?1 and b.operatorId = ?2")
    List<String> bookmarkedArticleIds(UUID env, String operatorId);

    @Modifying
    @Query("delete from ArticleBookmark b where b.environmentId = ?1 and b.articleId = ?2")
    void deleteByArticle(UUID env, String articleId);
}
