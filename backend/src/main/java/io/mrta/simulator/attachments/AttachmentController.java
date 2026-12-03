package io.mrta.simulator.attachments;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.domain.model.TicketAttachment;
import io.mrta.simulator.simidentity.SimActor;
import java.io.IOException;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;

/** Legacy /api/tickets/[id]/attachments and /attachments/[attachmentId]. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/tickets/{id}/attachments")
class AttachmentController {

    private final AttachmentService attachments;

    AttachmentController(AttachmentService attachments) {
        this.attachments = attachments;
    }

    @GetMapping
    Map<String, Object> list(SimActor actor, @PathVariable String id) {
        return Map.of("attachments", attachments.listAttachments(id));
    }

    /** multipart/form-data with a single "file" field. */
    @PostMapping
    ResponseEntity<Object> upload(SimActor actor, @PathVariable String id, @RequestParam(value = "file", required = false) MultipartFile file) throws IOException {
        if (file == null) throw ApiException.status(400, "A file is required");
        String name = file.getOriginalFilename() != null ? file.getOriginalFilename() : "file";
        return ResponseEntity.status(HttpStatus.CREATED).body(Map.of("attachment", attachments.addAttachment(id, name, file.getBytes(), actor)));
    }

    /** Always served as a download with nosniff, so an uploaded file can't run in the app's origin. */
    @GetMapping("/{attachmentId}")
    ResponseEntity<byte[]> download(SimActor actor, @PathVariable String id, @PathVariable String attachmentId) {
        TicketAttachment a = attachments.getAttachment(id, attachmentId);
        if (a == null) throw ApiException.status(404, "Attachment not found");
        return ResponseEntity.ok().header("Content-Type", a.getContentType()).header("Content-Length", String.valueOf(a.getSizeBytes()))
                .header("Content-Disposition", "attachment; filename=\"" + a.getFileName().replace("\"", "") + "\"").header("X-Content-Type-Options", "nosniff")
                .header("Content-Security-Policy", "default-src 'none'; sandbox").body(a.getData());
    }

    @DeleteMapping("/{attachmentId}")
    Map<String, Object> delete(SimActor actor, @PathVariable String id, @PathVariable String attachmentId) {
        attachments.deleteAttachment(id, attachmentId, actor);
        return Map.of("ok", true);
    }
}
