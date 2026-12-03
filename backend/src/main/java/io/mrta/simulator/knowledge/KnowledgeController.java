package io.mrta.simulator.knowledge;

import io.mrta.simulator.knowledge.KnowledgeDtos.ArticleDetailView;
import io.mrta.simulator.knowledge.KnowledgeDtos.ArticleList;
import io.mrta.simulator.knowledge.KnowledgeDtos.BookmarkResult;
import io.mrta.simulator.knowledge.KnowledgeDtos.CreateArticle;
import io.mrta.simulator.knowledge.KnowledgeDtos.SingleArticle;
import io.mrta.simulator.knowledge.KnowledgeDtos.UpdateArticle;
import io.mrta.simulator.simidentity.SimActor;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.Valid;
import tools.jackson.databind.JsonNode;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Replaces /api/articles*. The environment comes from the path and is checked by EnvironmentScopeInterceptor. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/articles")
class KnowledgeController {

    private final KnowledgeService knowledge;

    KnowledgeController(KnowledgeService knowledge) {
        this.knowledge = knowledge;
    }

    @GetMapping
    ArticleList list(SimActor actor, @RequestParam(required = false) String q, @RequestParam(required = false) String category,
            @RequestParam(defaultValue = "false") boolean bookmarked) {
        return new ArticleList(knowledge.list(actor, q, category, bookmarked));
    }

    @GetMapping("/{id}")
    ArticleDetailView get(SimActor actor, @PathVariable String id) {
        return knowledge.get(actor, id);
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    SingleArticle create(SimActor actor, @Valid @RequestBody CreateArticle body) {
        return new SingleArticle(knowledge.create(actor, body));
    }

    @PatchMapping("/{id}")
    @io.swagger.v3.oas.annotations.parameters.RequestBody(content = @Content(schema = @Schema(implementation = UpdateArticle.class)))
    SingleArticle update(SimActor actor, @PathVariable String id, @RequestBody JsonNode body) {
        return new SingleArticle(knowledge.update(actor, id, UpdateArticle.from(body)));
    }

    @DeleteMapping("/{id}")
    Map<String, Boolean> delete(SimActor actor, @PathVariable String id) {
        knowledge.delete(actor, id);
        return Map.of("ok", true);
    }

    @PostMapping("/{id}/bookmark")
    BookmarkResult toggleBookmark(SimActor actor, @PathVariable String id) {
        return new BookmarkResult(knowledge.toggleBookmark(actor, id));
    }
}
