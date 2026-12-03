package io.mrta.simulator.knowledge;

import io.mrta.simulator.common.tenancy.EnvScopedEntity;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

@Entity
@Table(name = "knowledge_article")
public class KnowledgeArticle extends EnvScopedEntity {

    @Column(name = "article_id", nullable = false, updatable = false)
    private String articleId;

    @Column(nullable = false)
    private String title;

    @Column(nullable = false)
    private String category;

    @Column(nullable = false)
    private String symptoms;

    private String prerequisites;

    @Column(nullable = false)
    private String procedure;

    private String commands;

    @Column(name = "expected_results")
    private String expectedResults;

    private String alternatives;

    @Column(name = "escalation_criteria")
    private String escalationCriteria;

    @Column(name = "is_draft", nullable = false)
    private boolean draft;

    @Column(name = "last_updated", nullable = false)
    private Instant lastUpdated;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    protected KnowledgeArticle() {
    }

    KnowledgeArticle(UUID environmentId, String id, String articleId, String title, String category, String symptoms,
            String procedure) {
        super(environmentId, id);
        this.articleId = articleId;
        this.title = title;
        this.category = category;
        this.symptoms = symptoms;
        this.procedure = procedure;
        this.createdAt = Instant.now();
        this.lastUpdated = createdAt;
    }

    void touch() {
        this.lastUpdated = Instant.now();
    }

    // Package-private setters: only KnowledgeService changes articles.
    void setTitle(String v) { this.title = v; }
    void setCategory(String v) { this.category = v; }
    void setSymptoms(String v) { this.symptoms = v; }
    void setPrerequisites(String v) { this.prerequisites = v; }
    void setProcedure(String v) { this.procedure = v; }
    void setCommands(String v) { this.commands = v; }
    void setExpectedResults(String v) { this.expectedResults = v; }
    void setAlternatives(String v) { this.alternatives = v; }
    void setEscalationCriteria(String v) { this.escalationCriteria = v; }
    void setDraft(boolean v) { this.draft = v; }

    public String getArticleId() { return articleId; }
    public String getTitle() { return title; }
    public String getCategory() { return category; }
    public String getSymptoms() { return symptoms; }
    public String getPrerequisites() { return prerequisites; }
    public String getProcedure() { return procedure; }
    public String getCommands() { return commands; }
    public String getExpectedResults() { return expectedResults; }
    public String getAlternatives() { return alternatives; }
    public String getEscalationCriteria() { return escalationCriteria; }
    public boolean isDraft() { return draft; }
    public Instant getLastUpdated() { return lastUpdated; }
    public Instant getCreatedAt() { return createdAt; }
}
