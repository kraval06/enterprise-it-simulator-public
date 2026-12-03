package io.mrta.simulator.knowledge;

import io.mrta.simulator.common.tenancy.EnvScopedEntity;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import java.util.UUID;

@Entity
@Table(name = "article_bookmark")
public class ArticleBookmark extends EnvScopedEntity {

    @Column(name = "operator_id", nullable = false)
    private String operatorId;

    @Column(name = "article_id", nullable = false)
    private String articleId;

    protected ArticleBookmark() {
    }

    ArticleBookmark(UUID environmentId, String id, String operatorId, String articleId) {
        super(environmentId, id);
        this.operatorId = operatorId;
        this.articleId = articleId;
    }

    public String getOperatorId() { return operatorId; }
    public String getArticleId() { return articleId; }
}
