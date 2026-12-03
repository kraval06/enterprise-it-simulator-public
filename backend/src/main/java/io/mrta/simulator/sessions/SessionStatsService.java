package io.mrta.simulator.sessions;

import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.HintReveal;
import io.mrta.simulator.domain.model.MajorIncident;
import io.mrta.simulator.domain.model.RepairWorkOrder;
import io.mrta.simulator.domain.model.ResolutionAttempt;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.TechnicianMistake;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of sessionStatsService.ts: session statistics computed only from recorded events (tickets, resolution attempts,
 * hint reveals, activity, the audit log). Frozen into summaryJson at the end of a session. Output keys follow the legacy
 * object literals so stored summaries read the same.
 */
@Service
public class SessionStatsService {

    private static final Map<String, Integer> CAPACITY_PER_HOUR = Map.of("EASY", 6, "MEDIUM", 8, "HARD", 10);
    private static final Map<String, Integer> TARGET_AVG_MINUTES = Map.of("EASY", 15, "MEDIUM", 12, "HARD", 10);
    public static final int MIN_SCORED_MINUTES = 10;
    private static final Map<String, Integer> DIFFICULTY_BONUS = Map.of("EASY", 0, "MEDIUM", 2, "HARD", 5);
    private static final Set<String> SYSTEM_ACTORS = Set.of("System Monitoring", "Resolution Monitor", "System");
    public static final List<String> NON_ACTION_AUDITS = List.of("LOGIN", "LOGOUT", "LOGIN_FAILED", "SIMULATION_START", "SIMULATION_END", "SIMULATION_PAUSE",
            "SIMULATION_RESUME", "SIMULATION_RESTART", "HINT_REVEALED");
    /** adminRisk.ts MISTAKE_POINTS / CORRECTED_FACTOR / MAX_MISTAKE_PENALTY. */
    private static final Map<String, Map<String, Double>> MISTAKE_POINTS = Map.of("EASY", Map.of("MINOR", 0.5, "RECOVERABLE", 1d, "SERIOUS", 2d), "MEDIUM",
            Map.of("MINOR", 1d, "RECOVERABLE", 2d, "SERIOUS", 4d), "HARD", Map.of("MINOR", 1d, "RECOVERABLE", 3d, "SERIOUS", 6d));
    private static final double CORRECTED_FACTOR = 0.35;
    private static final double MAX_MISTAKE_PENALTY = 25;
    static final int TIMELINE_BUCKETS = 8;
    static final long MIN_TIMELINE_SPAN_MS = 60_000;

    private final Db db;
    private final Catalogs catalogs;
    private final ObjectMapper mapper;

    public SessionStatsService(Db db, Catalogs catalogs, ObjectMapper mapper) {
        this.db = db;
        this.catalogs = catalogs;
        this.mapper = mapper;
    }

    private record Outcome(Ticket t, String resolvedAt, Long resolutionMs, Long firstResponseMs, List<Integer> hintLevels, int failedAttempts, String sla) {
    }

    private static String iso(Instant i) {
        return i == null ? null : JsonConfig.JS_ISO.format(i);
    }

    private static JsonNode num(Double v) {
        return v == null ? null : Workload.n(v);
    }

    private static Double avg(List<Long> values) {
        if (values.isEmpty()) return null;
        double sum = 0;
        for (long v : values) sum += v;
        return sum / values.size();
    }

    private static Double median(List<Long> values) {
        if (values.isEmpty()) return null;
        List<Long> s = values.stream().sorted().toList();
        int mid = s.size() / 2;
        return s.size() % 2 == 1 ? (double) s.get(mid) : (s.get(mid - 1) + s.get(mid)) / 2.0;
    }

    public static String gradeFor(double score) {
        return score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
    }

    /** JS Number.prototype.toFixed for the magnitudes used here. */
    static String fixed(double v, int digits) {
        return new java.math.BigDecimal(v).setScale(digits, java.math.RoundingMode.HALF_UP).toPlainString();
    }

    private String scenarioTitle(String scenarioId) {
        if (scenarioId == null) return null;
        for (JsonNode s : catalogs.current().path("scenarios")) if (s.path("id").asString().equals(scenarioId)) return s.path("title").asString();
        return null;
    }

    // ── timeline (src/lib/sessionTimeline.ts) ──

    static long timelineSpanMs(Instant start, Instant end) {
        return Math.max(MIN_TIMELINE_SPAN_MS, end.toEpochMilli() - start.toEpochMilli());
    }

    static List<Long> bucketOffsets(long span) {
        List<Long> out = new ArrayList<>();
        for (int i = 0; i < TIMELINE_BUCKETS; i++) out.add(Math.round((double) span * i / TIMELINE_BUCKETS));
        return out;
    }

    static String formatTimelineOffset(long offsetMs, long spanMs) {
        double step = (double) spanMs / TIMELINE_BUCKETS;
        if (step >= 60_000) {
            long totalMin = Math.round(offsetMs / 60_000.0);
            double steps = step / 60_000;
            if (steps == Math.rint(steps)) return totalMin >= 60 ? (totalMin / 60) + "h " + (totalMin % 60) + "m" : totalMin + "m";
        }
        long totalSec = Math.round(offsetMs / 1000.0);
        long h = totalSec / 3600;
        long m = (totalSec % 3600) / 60;
        long s = totalSec % 60;
        String mmss = m + ":" + String.format(Locale.ROOT, "%02d", s);
        return h != 0 ? h + ":" + String.format(Locale.ROOT, "%02d", m) + ":" + String.format(Locale.ROOT, "%02d", s) : mmss;
    }

    // ── stats ──

    public ObjectNode computeSessionStats(String sessionId, Instant now) {
        SimulationSession session = db.require(SimulationSession.class, sessionId, "Session");
        Instant end = session.getEndedAt() != null ? session.getEndedAt() : now;
        long pausedNow = session.getPausedAt() != null ? end.toEpochMilli() - session.getPausedAt().toEpochMilli() : 0;
        long activeMs = Math.max(0, end.toEpochMilli() - session.getStartedAt().toEpochMilli() - session.getPausedMs() - pausedNow);
        String difficulty = session.getDifficulty();

        List<Ticket> tickets = db.list("from Ticket t where t.environmentId = :env and t.sessionId = :s order by t.createdAt, t.id", Ticket.class, "s", sessionId);
        Map<String, List<TicketActivity>> activity = new HashMap<>();
        for (TicketActivity a : db.list("select a from TicketActivity a, Ticket t where a.environmentId = :env and t.environmentId = a.environmentId and t.id = a.ticketId"
                + " and t.sessionId = :s order by a.timestamp, a.id", TicketActivity.class, "s", sessionId)) {
            activity.computeIfAbsent(a.getTicketId(), k -> new ArrayList<>()).add(a);
        }
        Map<String, List<HintReveal>> hints = new HashMap<>();
        for (HintReveal h : db.list("select h from HintReveal h, Ticket t where h.environmentId = :env and t.environmentId = h.environmentId and t.id = h.ticketId"
                + " and t.sessionId = :s order by h.id", HintReveal.class, "s", sessionId)) {
            hints.computeIfAbsent(h.getTicketId(), k -> new ArrayList<>()).add(h);
        }
        Map<String, List<ResolutionAttempt>> attempts = new HashMap<>();
        for (ResolutionAttempt a : db.list("select a from ResolutionAttempt a, Ticket t where a.environmentId = :env and t.environmentId = a.environmentId"
                + " and t.id = a.ticketId and t.sessionId = :s order by a.createdAt, a.id", ResolutionAttempt.class, "s", sessionId)) {
            attempts.computeIfAbsent(a.getTicketId(), k -> new ArrayList<>()).add(a);
        }

        List<Outcome> outcomes = new ArrayList<>();
        for (Ticket t : tickets) {
            List<ResolutionAttempt> ra = attempts.getOrDefault(t.getId(), List.of());
            ResolutionAttempt firstSuccess = ra.stream().filter(ResolutionAttempt::isSuccess).findFirst().orElse(null);
            Instant resolvedAt = firstSuccess != null ? firstSuccess.getCreatedAt()
                    : List.of("RESOLVED", "CLOSED").contains(t.getStatus()) ? (t.getResolvedAt() != null ? t.getResolvedAt() : t.getClosedAt()) : null;
            TicketActivity firstHuman = activity.getOrDefault(t.getId(), List.of()).stream()
                    .filter(a -> !SYSTEM_ACTORS.contains(a.getActor()) && !a.getAction().equals("CREATED") && !a.getAction().equals("HINT_REVEALED")).findFirst().orElse(null);
            Instant responseAt = null;
            for (Instant i : new Instant[] {firstHuman == null ? null : firstHuman.getTimestamp(), resolvedAt}) {
                if (i != null && (responseAt == null || i.isBefore(responseAt))) responseAt = i;
            }
            String sla = resolvedAt != null ? (!resolvedAt.isAfter(t.getSlaDeadline()) ? "met" : "breached") : t.getSlaDeadline().isBefore(end) ? "breached" : "pending";
            List<Integer> levels = hints.getOrDefault(t.getId(), List.of()).stream().map(HintReveal::getLevel).sorted(Comparator.comparing(String::valueOf)).toList();
            int failed = (int) ra.stream().filter(a -> !a.isSuccess() && !a.isAutomatic()).count();
            long created = t.getCreatedAt().toEpochMilli();
            outcomes.add(new Outcome(t, iso(resolvedAt), resolvedAt != null ? resolvedAt.toEpochMilli() - created : null,
                    responseAt != null ? responseAt.toEpochMilli() - created : null, levels, failed, sla));
        }

        List<Outcome> resolved = outcomes.stream().filter(o -> o.resolutionMs() != null).toList();
        long resolvedNow = tickets.stream().filter(t -> List.of("RESOLVED", "CLOSED").contains(t.getStatus())).count();
        long reopened = outcomes.stream().filter(o -> o.t().getReopenCount() > 0).count();
        int failedAttempts = outcomes.stream().mapToInt(Outcome::failedAttempts).sum();
        List<Long> durations = resolved.stream().map(Outcome::resolutionMs).toList();
        Outcome fastest = null;
        Outcome slowest = null;
        for (Outcome o : resolved) {
            if (fastest == null || o.resolutionMs() < fastest.resolutionMs()) fastest = o;
            if (slowest == null || o.resolutionMs() > slowest.resolutionMs()) slowest = o;
        }
        List<HintReveal> allHints = new ArrayList<>();
        for (Ticket t : tickets) allHints.addAll(hints.getOrDefault(t.getId(), List.of()));
        long firstAttempt = resolved.stream().filter(o -> o.failedAttempts() == 0 && o.t().getReopenCount() == 0).count();
        long slaMet = outcomes.stream().filter(o -> o.sla().equals("met")).count();
        long slaBreached = outcomes.stream().filter(o -> o.sla().equals("breached")).count();

        List<Object[]> audits = db.list("select a.action, a.success from AuditEvent a where a.environmentId = :env and a.timestamp >= :from and a.timestamp <= :to"
                + " and a.actorId not in (select o.id from SimOperator o where o.environmentId = :env and o.system = true)", Object[].class, "from", session.getStartedAt(),
                "to", end);
        List<Object[]> actionAudits = audits.stream().filter(a -> !NON_ACTION_AUDITS.contains((String) a[0])).toList();

        // ── Score ──
        double hours = activeMs / 3_600_000.0;
        long capacity = Math.max(1, Math.round(hours * CAPACITY_PER_HOUR.get(difficulty)));
        int target = TARGET_AVG_MINUTES.get(difficulty);
        long neglected = outcomes.stream().filter(o -> o.resolvedAt() == null && end.toEpochMilli() - o.t().getCreatedAt().toEpochMilli() > target * 60_000L).count();
        long expected = Math.min(outcomes.size(), Math.max(capacity, resolved.size() + neglected));
        long hintPoints = resolved.stream().mapToLong(o -> o.hintLevels().stream().mapToLong(Integer::longValue).sum()).sum();
        Double avgMinutes = durations.isEmpty() ? null : avg(durations) / 60_000;

        record Component(String name, int weight, Double value, String detail) {
        }
        List<Component> components = List.of(
                new Component("Throughput", 30, outcomes.isEmpty() ? null : Math.min(1, resolved.size() / (double) Math.max(1, expected)),
                        resolved.size() + " resolved of " + expected + " reasonably achievable (capacity " + capacity + " for " + fixed(hours, 1) + "h on "
                                + difficulty.toLowerCase(Locale.ROOT) + ")"),
                new Component("Accuracy", 25, resolved.isEmpty() ? null : resolved.size() / (double) (resolved.size() + failedAttempts + reopened),
                        failedAttempts + " failed resolve attempt(s), " + reopened + " reopened ticket(s)"),
                new Component("SLA", 15, slaMet + slaBreached > 0 ? slaMet / (double) (slaMet + slaBreached) : null, slaMet + " met, " + slaBreached + " breached"),
                new Component("Independence", 15, resolved.isEmpty() ? null : Math.max(0, 1 - hintPoints / (double) (resolved.size() * 6)),
                        allHints.size() + " hint level(s) revealed"),
                new Component("Speed", 15, avgMinutes != null ? Math.min(1, target / Math.max(avgMinutes, 0.01)) : null,
                        "average " + (avgMinutes != null ? fixed(avgMinutes, 1) : "—") + " min vs " + target + " min target"));
        List<Component> scored = components.stream().filter(c -> c.value() != null).toList();
        int weightSum = scored.stream().mapToInt(Component::weight).sum();
        boolean tooShort = activeMs < MIN_SCORED_MINUTES * 60_000L;
        String unscoredReason = tooShort ? "Sessions shorter than " + MIN_SCORED_MINUTES + " active minutes aren't scored — not enough evidence for a fair grade."
                : resolved.isEmpty() ? "No tickets were resolved, so there's nothing to score." : null;
        Double base = null;
        if (unscoredReason == null && weightSum > 0) {
            double sum = 0;
            for (Component c : scored) sum += c.weight() * c.value();
            base = sum / weightSum * 100;
        }
        int bonus = base != null ? DIFFICULTY_BONUS.get(difficulty) : 0;
        ObjectNode operations = computeOperations(session, difficulty, end);
        double penalty = operations.path("mistakes").path("scorePenalty").asDouble();
        Long score = base != null ? Math.max(0, Math.min(100, Math.round(base + bonus - penalty))) : null;
        Double resolvedPerHour = hours > 0 ? resolved.size() / hours : null;

        // ── Breakdown ──
        ArrayNode byTier = mapper.createArrayNode();
        for (String tier : Workload.TIERS) {
            ObjectNode o = byTier.addObject();
            o.put("tier", tier);
            o.put("received", outcomes.stream().filter(x -> tier.equals(x.t().getDifficulty())).count());
            o.put("resolved", resolved.stream().filter(x -> tier.equals(x.t().getDifficulty())).count());
        }
        long span = timelineSpanMs(session.getStartedAt(), end);
        List<Long> offsets = bucketOffsets(span);
        ArrayNode timeline = mapper.createArrayNode();
        long start = session.getStartedAt().toEpochMilli();
        for (int i = 0; i < offsets.size(); i++) {
            long offset = offsets.get(i);
            double from = start + offset;
            double to = start + (double) span * (i + 1) / TIMELINE_BUCKETS;
            boolean last = i == TIMELINE_BUCKETS - 1;
            java.util.function.Predicate<String> in = isoStr -> {
                if (isoStr == null) return false;
                long ms = Instant.parse(isoStr).toEpochMilli();
                return ms >= from && (ms < to || (last && ms <= to));
            };
            ObjectNode b = timeline.addObject();
            b.put("startOffsetMs", offset);
            b.put("label", formatTimelineOffset(offset, span));
            b.put("received", outcomes.stream().filter(o -> in.test(iso(o.t().getCreatedAt()))).count());
            b.put("resolved", outcomes.stream().filter(o -> in.test(o.resolvedAt())).count());
        }

        ArrayNode achievements = mapper.createArrayNode();
        Double med = median(durations);
        Double slaCompliance = slaMet + slaBreached > 0 ? slaMet / (double) (slaMet + slaBreached) : null;
        if (resolved.size() >= 3 && allHints.isEmpty()) {
            achievement(achievements, "no-hints", "No Hints Needed", "Resolved " + resolved.size() + " tickets without revealing a single hint.");
        }
        if (resolved.size() >= 3 && med != null && med <= 5 * 60_000) {
            achievement(achievements, "fast", "Fast Resolver", "Median resolution time of " + fixed(med / 60_000, 1) + " minutes.");
        }
        if (resolved.size() >= 3 && failedAttempts == 0 && reopened == 0) {
            achievement(achievements, "accuracy", "Perfect Accuracy", "Every resolution was correct the first time — no failed attempts, nothing reopened.");
        }
        if (resolved.size() >= 10 || (resolved.size() >= 5 && (resolvedPerHour != null ? resolvedPerHour : 0) >= 10)) {
            achievement(achievements, "volume", "High Volume Technician",
                    resolved.size() + " tickets resolved (" + (resolvedPerHour != null ? fixed(resolvedPerHour, 1) : "undefined") + " per hour).");
        }
        if (resolved.size() >= 5 && slaCompliance != null && slaCompliance == 1) {
            achievement(achievements, "sla", "SLA Specialist", "100% SLA compliance across the session.");
        }

        ArrayNode previous = mapper.createArrayNode();
        for (SimulationSession p : db.top(8, "from SimulationSession p where p.environmentId = :env and p.status = 'ENDED' and p.id <> :id and p.summaryJson is not null"
                + " order by p.endedAt desc nulls last, p.id", SimulationSession.class, "id", sessionId)) {
            JsonNode sj = mapper.readTree(p.getSummaryJson());
            ObjectNode o = previous.addObject();
            o.put("id", p.getId());
            o.put("code", p.getCode());
            o.put("difficulty", p.getDifficulty());
            o.put("endedAt", iso(p.getEndedAt()));
            o.set("score", sj.path("performance").path("score").isMissingNode() ? null : sj.path("performance").path("score"));
            o.set("grade", sj.path("performance").path("grade").isMissingNode() ? null : sj.path("performance").path("grade"));
            o.set("resolved", sj.path("productivity").path("resolved").isMissingNode() ? null : sj.path("productivity").path("resolved"));
        }

        ObjectNode out = mapper.createObjectNode();
        ObjectNode s = out.putObject("session");
        s.put("id", session.getId());
        s.put("code", session.getCode());
        s.put("difficulty", difficulty);
        s.put("status", session.getStatus());
        s.put("startedAt", iso(session.getStartedAt()));
        s.put("endedAt", iso(session.getEndedAt()));
        s.put("activeMs", activeMs);
        s.put("startedByName", session.getStartedByName());

        ObjectNode prod = out.putObject("productivity");
        prod.put("received", outcomes.size());
        prod.put("resolved", resolved.size());
        prod.put("closed", tickets.stream().filter(t -> "CLOSED".equals(t.getStatus())).count());
        prod.put("reopened", reopened);
        prod.put("unresolved", outcomes.size() - resolvedNow);
        prod.set("resolutionRate", num(outcomes.isEmpty() ? null : resolved.size() / (double) outcomes.size()));

        ObjectNode time = out.putObject("time");
        time.set("avgResolutionMs", num(avg(durations)));
        time.set("medianResolutionMs", num(med));
        time.set("fastest", fastest == null ? null : mapper.createObjectNode().put("number", fastest.t().getNumber()).put("ms", fastest.resolutionMs()));
        time.set("slowest", slowest == null ? null : mapper.createObjectNode().put("number", slowest.t().getNumber()).put("ms", slowest.resolutionMs()));
        time.set("avgFirstResponseMs", num(avg(outcomes.stream().map(Outcome::firstResponseMs).filter(v -> v != null).toList())));

        ObjectNode ts = out.putObject("troubleshooting");
        ts.put("hintsUsed", allHints.size());
        ObjectNode byLevel = ts.putObject("hintsByLevel");
        for (int lvl = 1; lvl <= 3; lvl++) {
            int l = lvl;
            byLevel.put(String.valueOf(l), allHints.stream().filter(h -> h.getLevel() == l).count());
        }
        ts.put("resolvedWithoutHints", resolved.stream().filter(o -> o.hintLevels().isEmpty()).count());
        ts.put("failedAttempts", failedAttempts);
        ts.put("firstAttemptResolutions", firstAttempt);
        ts.put("adminActions", actionAudits.size());

        ObjectNode q = out.putObject("quality");
        q.put("correctResolutions", resolved.stream().filter(o -> o.t().getReopenCount() == 0).count());
        q.put("rejectedAdminActions", actionAudits.stream().filter(a -> !Boolean.TRUE.equals(a[1])).count());
        q.put("slaMet", slaMet);
        q.put("slaBreached", slaBreached);
        q.set("slaCompliance", num(slaCompliance));
        q.put("escalations", tickets.stream().filter(t -> activity.getOrDefault(t.getId(), List.of()).stream()
                .anyMatch(a -> a.getAction().equals("STATUS_CHANGED") && "Status -> PENDING_VENDOR".equals(a.getDetails()))).count());
        q.set("reopenRate", num(resolved.isEmpty() ? null : reopened / (double) resolved.size()));

        ObjectNode perf = out.putObject("performance");
        if (score == null) perf.putNull("score");
        else perf.put("score", score);
        perf.put("grade", score != null ? gradeFor(score) : null);
        perf.put("unscoredReason", score == null ? unscoredReason : null);
        ArrayNode comps = perf.putArray("components");
        for (Component c : components) {
            ObjectNode o = comps.addObject();
            o.put("name", c.name());
            o.put("weight", c.weight());
            o.set("value", num(c.value()));
            o.put("detail", c.detail());
        }
        perf.set("resolvedPerHour", num(resolvedPerHour));
        perf.put("capacity", capacity);
        perf.put("difficultyBonus", bonus);

        out.set("operations", operations);
        out.set("byTier", byTier);
        out.set("timeline", timeline);
        out.set("achievements", achievements);
        out.set("previous", previous);
        ArrayNode list = out.putArray("tickets");
        for (Outcome o : outcomes) {
            Ticket t = o.t();
            ObjectNode x = list.addObject();
            x.put("id", t.getId());
            x.put("number", t.getNumber());
            x.put("shortDescription", t.getShortDescription());
            String title = scenarioTitle(t.getScenarioId());
            x.put("scenario", title != null ? title : t.getCategory());
            x.put("tier", t.getDifficulty());
            x.put("priority", t.getPriority());
            x.put("status", t.getStatus());
            x.put("createdAt", iso(t.getCreatedAt()));
            x.put("resolvedAt", o.resolvedAt());
            x.put("resolutionMs", o.resolutionMs());
            x.put("firstResponseMs", o.firstResponseMs());
            ArrayNode lv = x.putArray("hintLevels");
            o.hintLevels().forEach(lv::add);
            x.put("failedAttempts", o.failedAttempts());
            x.put("reopenCount", t.getReopenCount());
            x.put("sla", o.sla());
        }
        return out;
    }

    private static void achievement(ArrayNode a, String id, String title, String description) {
        a.addObject().put("id", id).put("title", title).put("description", description);
    }

    /** Major incidents, repairs and mistakes for a session, all from recorded events. */
    private ObjectNode computeOperations(SimulationSession session, String difficulty, Instant end) {
        String sid = session.getId();
        List<MajorIncident> incidents = db.list("from MajorIncident i where i.environmentId = :env and i.sessionId = :s order by i.id", MajorIncident.class, "s", sid);
        List<RepairWorkOrder> orders = db.list("from RepairWorkOrder o where o.environmentId = :env and o.sessionId = :s order by o.id", RepairWorkOrder.class, "s", sid);
        List<TechnicianMistake> mistakes = db.list("from TechnicianMistake m where m.environmentId = :env and m.sessionId = :s order by m.createdAt, m.id",
                TechnicianMistake.class, "s", sid);
        long parts = db.count("select count(r) from PartReservation r, RepairWorkOrder o where r.environmentId = :env and o.environmentId = r.environmentId"
                + " and o.id = r.workOrderId and r.status = 'CONSUMED' and o.sessionId = :s", "s", sid);
        long actions = db.count("select count(a) from AuditEvent a where a.environmentId = :env and a.timestamp >= :from and a.timestamp <= :to and a.action not in :non"
                + " and exists (select 1 from SimOperator o where o.environmentId = a.environmentId and o.id = a.actorId and o.system = false)", "from", session.getStartedAt(),
                "to", end, "non", NON_ACTION_AUDITS);
        long firstAttempts = db.count("select count(t) from Ticket t where t.environmentId = :env and t.sessionId = :s and t.status in ('RESOLVED', 'CLOSED')"
                + " and t.reopenCount = 0 and not exists (select 1 from ResolutionAttempt a where a.environmentId = t.environmentId and a.ticketId = t.id and a.success = false)",
                "s", sid);

        List<MajorIncident> restored = incidents.stream().filter(i -> i.getRestoredAt() != null).toList();
        List<Long> restorations = restored.stream().map(i -> i.getRestoredAt().toEpochMilli() - i.getStartedAt().toEpochMilli()).toList();
        List<RepairWorkOrder> completed = orders.stream().filter(o -> "COMPLETED".equals(o.getStatus())).toList();
        long incorrectRepairs = orders.stream().filter(RepairWorkOrder::isMisdiagnosed).count();
        List<TechnicianMistake> correctedList = mistakes.stream().filter(m -> m.getCorrectedAt() != null).toList();
        List<Long> recovery = correctedList.stream().filter(m -> m.getCheck() != null && !m.getCheck().isEmpty())
                .map(m -> m.getCorrectedAt().toEpochMilli() - m.getCreatedAt().toEpochMilli()).toList();
        long openDowntime = 0;
        for (TechnicianMistake m : mistakes) if (m.getCorrectedAt() == null) openDowntime += end.toEpochMilli() - m.getCreatedAt().toEpochMilli();
        double penaltySum = 0;
        for (TechnicianMistake m : mistakes) {
            Double pts = MISTAKE_POINTS.get(difficulty).get(m.getSeverity());
            penaltySum += (pts == null ? Double.NaN : pts) * (m.getCorrectedAt() != null ? CORRECTED_FACTOR : 1);
        }
        double scorePenalty = Math.min(MAX_MISTAKE_PENALTY, penaltySum);

        ObjectNode out = mapper.createObjectNode();
        ObjectNode inc = out.putObject("incidents");
        inc.put("handled", incidents.size());
        inc.put("restored", restored.size());
        inc.put("employeesAffected", incidents.stream().mapToLong(MajorIncident::getAffectedEmployees).sum());
        Double avgRestore = avg(restorations);
        if (avgRestore == null) inc.putNull("avgRestorationMs");
        else inc.put("avgRestorationMs", Math.round(avgRestore));
        ArrayNode il = inc.putArray("list");
        for (MajorIncident i : incidents) il.addObject().put("number", i.getNumber()).put("title", i.getTitle()).put("status", i.getStatus());

        ObjectNode rep = out.putObject("repairs");
        rep.put("completed", completed.size());
        rep.put("opened", orders.size());
        rep.set("accuracy", num(completed.size() + incorrectRepairs > 0
                ? completed.stream().filter(o -> !o.isMisdiagnosed()).count() / (double) (completed.size() + incorrectRepairs) : null));
        rep.put("misdiagnosed", incorrectRepairs);
        rep.put("partsUsed", parts);

        ObjectNode mis = out.putObject("mistakes");
        mis.put("totalAdminActions", actions);
        mis.put("incorrectActions", mistakes.size());
        mis.put("highRisk", mistakes.stream().filter(m -> "HIGH".equals(m.getRisk())).count());
        mis.put("secondaryTickets", mistakes.stream().filter(m -> m.getSecondaryTicketId() != null && !m.getSecondaryTicketId().isEmpty()).count());
        mis.put("corrected", correctedList.size());
        Double avgRecovery = avg(recovery);
        if (avgRecovery == null) mis.putNull("avgRecoveryMs");
        else mis.put("avgRecoveryMs", Math.round(avgRecovery));
        mis.put("preventableDowntimeMs", mistakes.stream().mapToLong(TechnicianMistake::getDowntimeMs).sum() + openDowntime);
        mis.put("unnecessaryGrants", mistakes.stream().filter(m -> "UNNECESSARY_ACCESS".equals(m.getKind())).count());
        mis.put("firstAttemptFixes", firstAttempts);
        mis.set("scorePenalty", num(Math.round(scorePenalty * 10) / 10.0));
        ArrayNode ml = mis.putArray("list");
        for (TechnicianMistake m : mistakes) {
            ml.addObject().put("kind", m.getKind()).put("severity", m.getSeverity()).put("risk", m.getRisk()).put("description", m.getDescription())
                    .put("corrected", m.getCorrectedAt() != null);
        }
        return out;
    }
}
