package io.mrta.simulator.timeline;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import tools.jackson.databind.node.ObjectNode;

/** Legacy /api/tickets/[id]/activity (technician timeline) and /api/tickets/[id]/stream (its SSE stream). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/tickets/{id}")
class TimelineController {

    private final TicketEventService events;
    private final TimelineStreams streams;

    TimelineController(TicketEventService events, TimelineStreams streams) {
        this.events = events;
        this.streams = streams;
    }

    /** Number(x) || 0. */
    static long cursor(String raw) {
        if (raw == null) return 0;
        String t = raw.trim();
        if (t.isEmpty()) return 0;
        try {
            double d = Double.parseDouble(t);
            return Double.isFinite(d) ? (long) d : 0;
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    @GetMapping("/activity")
    ObjectNode activity(SimActor actor, @PathVariable String id, @RequestParam(required = false) String after) {
        ObjectNode t = events.staffActivity(id, cursor(after));
        if (t == null) throw ApiException.status(404, "Ticket not found");
        return t;
    }

    @GetMapping(value = "/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    ResponseEntity<SseEmitter> stream(SimActor actor, @PathVariable String id, @RequestParam(required = false) String after,
            @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId) {
        if (!events.ticketExists(id)) throw ApiException.status(404, "Ticket not found");
        long start = cursor(lastEventId != null ? lastEventId : after);
        SseEmitter emitter = streams.open(actor.environmentId(), start, a -> events.staffStreamPayload(id, a), () -> events.operatorStillAllowed(actor.id()));
        return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-cache, no-transform").header("X-Accel-Buffering", "no").body(emitter);
    }
}
