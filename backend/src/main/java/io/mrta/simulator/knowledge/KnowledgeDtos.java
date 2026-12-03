package io.mrta.simulator.knowledge;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;
import io.mrta.simulator.common.api.ApiException;
import java.util.Map;
import java.util.Optional;
import tools.jackson.databind.JsonNode;

/** API shapes for the Knowledge Base. Field names match the legacy JSON, so the frontend types carry over. */
public final class KnowledgeDtos {

    private KnowledgeDtos() {
    }

    public record ArticleView(String id, String articleId, String title, String category, String symptoms,
            String prerequisites, String procedure, String commands, String expectedResults, String alternatives,
            String escalationCriteria, boolean isDraft, Instant lastUpdated, Instant createdAt, boolean isBookmarked) {

        static ArticleView of(KnowledgeArticle a, boolean bookmarked) {
            return new ArticleView(a.getId(), a.getArticleId(), a.getTitle(), a.getCategory(), a.getSymptoms(),
                    a.getPrerequisites(), a.getProcedure(), a.getCommands(), a.getExpectedResults(), a.getAlternatives(),
                    a.getEscalationCriteria(), a.isDraft(), a.getLastUpdated(), a.getCreatedAt(), bookmarked);
        }
    }

    public record TicketLinkView(TicketRef ticket) {
    }

    public record TicketRef(String id, String number, String shortDescription, String status) {
    }

    /**
     * An article with the tickets it is linked to, flat like the legacy JSON. {@code ticketLinks}
     * stays empty until tickets move to this backend (Phase 5, ticket_knowledge_link).
     */
    public record ArticleDetail(String id, String articleId, String title, String category, String symptoms,
            String prerequisites, String procedure, String commands, String expectedResults, String alternatives,
            String escalationCriteria, boolean isDraft, Instant lastUpdated, Instant createdAt, boolean isBookmarked,
            List<TicketLinkView> ticketLinks) {

        static ArticleDetail of(ArticleView a, List<TicketLinkView> links) {
            return new ArticleDetail(a.id(), a.articleId(), a.title(), a.category(), a.symptoms(), a.prerequisites(),
                    a.procedure(), a.commands(), a.expectedResults(), a.alternatives(), a.escalationCriteria(), a.isDraft(),
                    a.lastUpdated(), a.createdAt(), a.isBookmarked(), links);
        }
    }

    public record ArticleDetailView(ArticleDetail article) {
    }

    public record ArticleList(List<ArticleView> articles) {
    }

    public record SingleArticle(ArticleView article) {
    }

    public record BookmarkResult(boolean bookmarked) {
    }

    public record CreateArticle(
            @NotBlank @Size(max = 300) String title,
            @NotBlank @Size(max = 120) String category,
            @NotBlank @Size(max = 20_000) String symptoms,
            @Size(max = 20_000) String prerequisites,
            @NotBlank @Size(max = 50_000) String procedure,
            @Size(max = 20_000) String commands,
            @Size(max = 20_000) String expectedResults,
            @Size(max = 20_000) String alternatives,
            @Size(max = 20_000) String escalationCriteria,
            Boolean isDraft) {
    }

    /**
     * Partial update. Each field: absent = unchanged, explicit {@code null} = cleared
     * (only optional fields may be cleared), value = set. Unknown properties are ignored:
     * the legacy UI sends the whole article back, including {@code isBookmarked} and
     * {@code ticketLinks}.
     *
     * <p>Built from the raw JSON by {@link #from(JsonNode)}, because Jackson maps an
     * absent and an explicit-null {@code Optional} to the same value. This record is also
     * the documented request schema.
     */
    public record UpdateArticle(
            Optional<String> title,
            Optional<String> category,
            Optional<String> symptoms,
            Optional<String> prerequisites,
            Optional<String> procedure,
            Optional<String> commands,
            Optional<String> expectedResults,
            Optional<String> alternatives,
            Optional<String> escalationCriteria,
            Optional<Boolean> isDraft) {

        private static final Map<String, Integer> MAX = Map.of("title", 300, "category", 120, "procedure", 50_000);

        public static UpdateArticle from(JsonNode body) {
            if (body == null || !body.isObject()) {
                throw ApiException.badRequest("validation_failed", "Expected a JSON object");
            }
            return new UpdateArticle(text(body, "title"), text(body, "category"), text(body, "symptoms"),
                    text(body, "prerequisites"), text(body, "procedure"), text(body, "commands"),
                    text(body, "expectedResults"), text(body, "alternatives"), text(body, "escalationCriteria"),
                    bool(body, "isDraft"));
        }

        /** null = absent (unchanged); empty = explicit null; value otherwise. */
        @SuppressWarnings("OptionalAssignedToNull")
        private static Optional<String> text(JsonNode body, String field) {
            if (!body.has(field)) {
                return null;
            }
            JsonNode v = body.get(field);
            if (v.isNull()) {
                return Optional.empty();
            }
            if (!v.isString()) {
                throw ApiException.badRequest("validation_failed", field + " must be a string");
            }
            String s = v.asString();
            if (s.length() > MAX.getOrDefault(field, 20_000)) {
                throw ApiException.badRequest("validation_failed", field + " is too long");
            }
            return Optional.of(s);
        }

        @SuppressWarnings("OptionalAssignedToNull")
        private static Optional<Boolean> bool(JsonNode body, String field) {
            if (!body.has(field)) {
                return null;
            }
            JsonNode v = body.get(field);
            if (v.isNull()) {
                return Optional.empty();
            }
            if (!v.isBoolean()) {
                throw ApiException.badRequest("validation_failed", field + " must be a boolean");
            }
            return Optional.of(v.asBoolean());
        }
    }
}
