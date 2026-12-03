package io.mrta.simulator.attachments;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketAttachment;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.TicketService;
import java.util.Locale;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of attachmentService.ts: size- and type-limited ticket attachments, always downloaded (never rendered inline). */
@Service
public class AttachmentService {

    public static final int MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
    /** The stored (and served) type comes from the extension, never from the client's claim. */
    static final Map<String, String> TYPE_BY_EXT = Map.ofEntries(Map.entry("png", "image/png"), Map.entry("jpg", "image/jpeg"), Map.entry("jpeg", "image/jpeg"),
            Map.entry("gif", "image/gif"), Map.entry("webp", "image/webp"), Map.entry("pdf", "application/pdf"), Map.entry("txt", "text/plain"),
            Map.entry("log", "text/plain"), Map.entry("csv", "text/csv"), Map.entry("json", "application/json"), Map.entry("zip", "application/zip"),
            Map.entry("doc", "application/msword"), Map.entry("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            Map.entry("xls", "application/vnd.ms-excel"), Map.entry("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            Map.entry("pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"));

    private final Db db;
    private final TicketService tickets;
    private final SimAuditService audit;
    private final ObjectMapper mapper;

    public AttachmentService(Db db, TicketService tickets, SimAuditService audit, ObjectMapper mapper) {
        this.db = db;
        this.tickets = tickets;
        this.audit = audit;
        this.mapper = mapper;
    }

    public static String sanitizeFileName(String name) {
        String[] parts = name.split("[\\\\/]", -1);
        String base = parts[parts.length - 1];
        String clean = base.replaceAll("[^A-Za-z0-9_.\\- ()]", "_");
        if (clean.length() > 120) clean = clean.substring(0, 120);
        return clean.isEmpty() ? "file" : clean;
    }

    private ObjectNode meta(TicketAttachment a) {
        ObjectNode o = mapper.createObjectNode();
        o.put("id", a.getId());
        o.put("fileName", a.getFileName());
        o.put("contentType", a.getContentType());
        o.put("sizeBytes", a.getSizeBytes());
        o.put("uploadedBy", a.getUploadedBy());
        o.put("createdAt", JsonConfig.JS_ISO.format(a.getCreatedAt()));
        return o;
    }

    /** Errors are 400s carrying the legacy message. */
    @Transactional
    public ObjectNode addAttachment(String ticketId, String originalName, byte[] bytes, SimActor actor) {
        Ticket ticket = ticketId == null ? null : db.find(Ticket.class, ticketId);
        if (ticket == null) throw ApiException.status(400, "No Ticket found");
        String fileName = sanitizeFileName(originalName);
        if (bytes.length == 0) throw ApiException.status(400, "The file is empty.");
        if (bytes.length > MAX_ATTACHMENT_BYTES) {
            throw ApiException.status(400, fileName + " is " + LegacyFormat.toFixed(bytes.length / 1048576.0, 1) + " MB — the limit is 2 MB.");
        }
        String ext = fileName.substring(fileName.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        String type = TYPE_BY_EXT.get(ext);
        if (type == null || !fileName.contains(".")) {
            throw ApiException.status(400, fileName + ": file type not allowed (images, PDF, text/log/CSV/JSON, Office documents or ZIP).");
        }
        TicketAttachment a = db.persist(new TicketAttachment(Db.env(), Ids.newId()).setTicketId(ticketId).setFileName(fileName).setContentType(type).setSizeBytes(bytes.length)
                .setData(bytes).setUploadedBy(actor.displayName()));
        tickets.addActivity(ticketId, actor.displayName(), "Attachment added", fileName + " (" + (int) Math.ceil(bytes.length / 1024.0) + " KB)");
        audit.log(actor, "TICKET_ATTACHMENT_ADD", "Ticket", ticketId, ticket.getNumber() + ": " + fileName);
        return meta(a);
    }

    @Transactional(readOnly = true)
    public ArrayNode listAttachments(String ticketId) {
        ArrayNode out = mapper.createArrayNode();
        db.list("from TicketAttachment a where a.environmentId = :env and a.ticketId = :t order by a.createdAt, a.id", TicketAttachment.class, "t", ticketId)
                .forEach(a -> out.add(meta(a)));
        return out;
    }

    @Transactional(readOnly = true)
    public TicketAttachment getAttachment(String ticketId, String attachmentId) {
        return db.first("from TicketAttachment a where a.environmentId = :env and a.id = :id and a.ticketId = :t", TicketAttachment.class, "id", attachmentId, "t", ticketId)
                .orElse(null);
    }

    @Transactional
    public void deleteAttachment(String ticketId, String attachmentId, SimActor actor) {
        TicketAttachment a = getAttachment(ticketId, attachmentId);
        if (a == null) throw ApiException.status(404, "Attachment not found.");
        Ticket ticket = db.find(Ticket.class, ticketId);
        db.remove(a);
        tickets.addActivity(ticketId, actor.displayName(), "Attachment removed", a.getFileName());
        audit.log(actor, "TICKET_ATTACHMENT_DELETE", "Ticket", ticketId, ticket.getNumber() + ": " + a.getFileName());
    }
}
