package io.mrta.simulator.timeline;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import java.io.IOException;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.LongFunction;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of src/lib/sse.ts: Server-Sent Events for ticket timelines. The database is the source of truth: each connection
 * polls the persisted TicketEvent rows once a second and sends only rows newer than its cursor; every event carries
 * {@code id:} so a reconnecting EventSource resumes via Last-Event-ID without duplicates.
 */
@Component
public class TimelineStreams {

    private static final Logger log = LoggerFactory.getLogger(TimelineStreams.class);
    private static final long INTERVAL_MS = 1000;

    private final ScheduledExecutorService pollers = Executors.newScheduledThreadPool(2, r -> {
        Thread t = new Thread(r, "timeline-sse");
        t.setDaemon(true);
        return t;
    });

    /**
     * Opens a stream. {@code load(afterId)} returns {events, ticket} or null when the ticket is gone; {@code stillAllowed}
     * is re-checked every 15 polls. Both run with the environment in scope.
     */
    public SseEmitter open(UUID environmentId, long startAfter, LongFunction<ObjectNode> load, BooleanSupplier stillAllowed) {
        SseEmitter emitter = new SseEmitter(0L);
        AtomicLong lastId = new AtomicLong(startAfter);
        AtomicReference<String> lastTicket = new AtomicReference<>("");
        AtomicInteger tick = new AtomicInteger();
        AtomicReference<ScheduledFuture<?>> task = new AtomicReference<>();
        Runnable stop = () -> {
            ScheduledFuture<?> f = task.get();
            if (f != null) f.cancel(false);
        };
        emitter.onCompletion(stop);
        emitter.onTimeout(stop);
        emitter.onError(e -> stop.run());
        try {
            emitter.send(SseEmitter.event().reconnectTime(2000));
        } catch (IOException e) {
            return emitter;
        }
        task.set(pollers.scheduleWithFixedDelay(() -> {
            int n = tick.getAndIncrement();
            try (var scope = EnvironmentContext.enter(environmentId)) {
                if (stillAllowed != null && n > 0 && n % 15 == 0 && !stillAllowed.getAsBoolean()) {
                    end(emitter, "Your session ended.");
                    stop.run();
                    return;
                }
                ObjectNode data = load.apply(lastId.get());
                if (data == null) {
                    end(emitter, "Ticket not found.");
                    stop.run();
                    return;
                }
                for (JsonNode e : data.path("events")) {
                    long id = e.path("id").asLong();
                    emitter.send(SseEmitter.event().id(Long.toString(id)).name("activity").data(e.toString(), MediaType.TEXT_PLAIN));
                    lastId.accumulateAndGet(id, Math::max);
                }
                String t = data.path("ticket").toString();
                if (!t.equals(lastTicket.get())) {
                    lastTicket.set(t);
                    emitter.send(SseEmitter.event().name("ticket").data(t, MediaType.TEXT_PLAIN));
                }
                if (n % 15 == 14) emitter.send(SseEmitter.event().comment(" keep-alive"));
            } catch (IOException | IllegalStateException e) {
                stop.run(); // the client went away
            } catch (RuntimeException e) {
                log.error("[sse] timeline poll failed", e);
            }
        }, 0, INTERVAL_MS, TimeUnit.MILLISECONDS));
        return emitter;
    }

    private static void end(SseEmitter emitter, String reason) throws IOException {
        emitter.send(SseEmitter.event().name("end").data("{\"reason\":\"" + reason + "\"}", MediaType.TEXT_PLAIN));
        emitter.complete();
    }
}
