package io.mrta.simulator.legacy;

import io.mrta.simulator.platform.account.PlatformAccountRepository;
import java.nio.file.Path;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.stereotype.Component;

/**
 * Command-line tools (run with scripts/migration/*.sh, never in the web server):
 *
 * <pre>
 *   --mrta.tool=install-baseline  --mrta.import.source=/tmp/baseline.db  [--mrta.import.description=...]
 *   --mrta.tool=import-developer  --mrta.import.source=/path/copy-of-dev.db --mrta.import.owner-email=you@example.com
 *   --mrta.tool=retention-review  [--mrta.retention.apply=true]   (accounts from before the inactivity policy: list; apply = initialize with a full grace period)
 *   --mrta.tool=account-cleanup   [--mrta.retention.execute=true] (one inactivity/guest cleanup run now; dry run by default)
 *   --mrta.tool=mail-test         --mrta.mail.test-to=you@example.com   (one message through the configured SMTP relay)
 *   --mrta.tool=grant-platform-admin --mrta.admin.email=you@example.com   (first Platform Administrator: promotes a registered account)
 *   --mrta.tool=validate-checks   --mrta.validate.environment=&lt;uuid&gt; --mrta.validate.checks=checks.json --mrta.validate.out=out.json
 *                                 (runs the resolution validator over a JSON array of checks; used by the validator parity)
 *   --mrta.tool=generate-scenarios --mrta.generate.environment=&lt;uuid&gt; --mrta.generate.plan=plan.json --mrta.generate.out=out.json
 *                                 (plan: [{scenarioId, seed}]; generates each as system.monitor and dumps the state before and after;
 *                                 used by the scenario parity)
 * </pre>
 */
@Component
@ConditionalOnProperty(name = "mrta.tool")
class LegacyToolRunner implements ApplicationRunner {

    private static final Logger log = LoggerFactory.getLogger(LegacyToolRunner.class);

    private final BaselineTemplateService service;
    private final PlatformAccountRepository accounts;
    private final ConfigurableApplicationContext context;
    private final io.mrta.simulator.tickets.ResolutionValidator validator;
    private final tools.jackson.databind.ObjectMapper mapper;

    LegacyToolRunner(BaselineTemplateService service, PlatformAccountRepository accounts, ConfigurableApplicationContext context,
            io.mrta.simulator.tickets.ResolutionValidator validator, tools.jackson.databind.ObjectMapper mapper) {
        this.service = service;
        this.accounts = accounts;
        this.context = context;
        this.validator = validator;
        this.mapper = mapper;
    }

    /** Runs every check in its own read-only transaction, inside the given environment. */
    /**
     * Keeps a running backend's heartbeat (arrivals, sweeps, monitoring polls, automation) away from the environment
     * while a tool compares its state: the heartbeat only works on READY environments, so it is RESTORING meanwhile, and
     * a tick that had already started gets time to finish first. READY again afterwards.
     */
    private interface Fence extends AutoCloseable {
        @Override
        void close();
    }

    private Fence fence(java.util.UUID environmentId) {
        var jdbc = context.getBean(org.springframework.jdbc.core.JdbcTemplate.class);
        jdbc.update("UPDATE training_environment SET status = 'RESTORING' WHERE id = ? AND status = 'READY'", environmentId);
        try {
            Thread.sleep(6_000);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return () -> jdbc.update("UPDATE training_environment SET status = 'READY' WHERE id = ? AND status = 'RESTORING'", environmentId);
    }

    private void validateChecks() throws java.io.IOException {
        var env = context.getEnvironment();
        java.util.UUID environmentId = java.util.UUID.fromString(env.getRequiredProperty("mrta.validate.environment"));
        String[] checks = mapper.readValue(Path.of(env.getRequiredProperty("mrta.validate.checks")).toFile(), String[].class);
        var tx = new org.springframework.transaction.support.TransactionTemplate(context.getBean(org.springframework.transaction.PlatformTransactionManager.class));
        tx.setReadOnly(true);
        var out = new java.util.ArrayList<Object>();
        try (var fence = fence(environmentId); var scope = io.mrta.simulator.common.tenancy.EnvironmentContext.enter(environmentId)) {
            for (String check : checks) {
                try {
                    out.add(tx.execute(s -> validator.validateResolution(check)));
                } catch (RuntimeException e) {
                    out.add(java.util.Map.of("threw", true));
                }
            }
        }
        mapper.writeValue(Path.of(env.getRequiredProperty("mrta.validate.out")).toFile(), out);
        log.info("validate-checks: {} checks", checks.length);
    }

    /** Generates each planned scenario (seeded, restricted to that one id) and dumps the environment before and after. */
    private void generateScenarios() throws java.io.IOException {
        var env = context.getEnvironment();
        java.util.UUID environmentId = java.util.UUID.fromString(env.getRequiredProperty("mrta.generate.environment"));
        tools.jackson.databind.JsonNode plan = mapper.readTree(Path.of(env.getRequiredProperty("mrta.generate.plan")).toFile());
        var engine = context.getBean(io.mrta.simulator.scenarios.ScenarioEngine.class);
        var system = context.getBean(io.mrta.simulator.tickets.SystemOperators.class);
        var dump = context.getBean(StateDump.class);
        var tx = new org.springframework.transaction.support.TransactionTemplate(context.getBean(org.springframework.transaction.PlatformTransactionManager.class));
        var out = mapper.createObjectNode();
        try (var fence = fence(environmentId); var scope = io.mrta.simulator.common.tenancy.EnvironmentContext.enter(environmentId)) {
            out.set("before", dump.dump(environmentId));
            var actor = tx.execute(s -> system.system());
            var results = out.putArray("results");
            var simulation = context.getBean(io.mrta.simulator.sessions.SimulationService.class);
            var operators = context.getBean(io.mrta.simulator.simidentity.SimOperatorRepository.class);
            for (var step : plan) {
                if (step.hasNonNull("op")) {
                    String op = step.path("op").asString();
                    var who = tx.execute(s -> io.mrta.simulator.tickets.SystemOperators.actor(operators
                            .findByEnvironmentIdAndUsername(environmentId, step.path("actor").asString("system.monitor")).orElseThrow()));
                    var r = results.addObject().put("op", op);
                    if (op.equals("situations")) {
                        var db = context.getBean(io.mrta.simulator.common.tenancy.Db.class);
                        var situations = context.getBean(io.mrta.simulator.conversations.SituationService.class);
                        var arr = r.putArray("result");
                        tx.executeWithoutResult(s -> {
                            for (var t : db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED' order by t.number",
                                    io.mrta.simulator.domain.model.Ticket.class)) {
                                var x = situations.buildSituation(t.getId());
                                var o = arr.addObject().put("ticket", t.getNumber()).put("device", x.device() != null ? x.device().hostname() : null).put("app", x.app())
                                        .put("fixed", x.fixed()).put("observable", x.observable()).put("signInError", x.signInError()).put("cloudSignInError", x.cloudSignInError());
                                var obs = o.putArray("observations");
                                for (var ob : x.observations()) {
                                    obs.addObject().put("kind", ob.kind()).put("fixed", ob.fixed()).put("observable", ob.observable()).put("error", ob.error()).put("now", ob.now())
                                            .put("fixedLine", ob.fixedLine()).put("retryAction", ob.retryAction()).put("app", ob.app());
                                }
                            }
                        });
                        continue;
                    }
                    if (op.equals("replies")) {
                        r.set("result", replies(tx, who, step.path("bodies")));
                        continue;
                    }
                    try {
                        tools.jackson.databind.JsonNode res = switch (op) {
                            case "start" -> simulation.startSession(who, step.path("difficulty").asString(), step.hasNonNull("seed") ? step.path("seed").asLong() : null,
                                    step.hasNonNull("initialTickets") ? step.path("initialTickets").asInt() : null);
                            case "end" -> simulation.endSession(who);
                            case "pause" -> simulation.pauseSession(who);
                            case "resume" -> simulation.resumeSession(who);
                            case "incident", "maybeIncident" -> {
                                var generator = context.getBean(io.mrta.simulator.incidents.MajorIncidentGenerator.class);
                                var db = context.getBean(io.mrta.simulator.common.tenancy.Db.class);
                                String sessionId = step.path("inSession").asBoolean(false) ? tx.execute(x -> db.first(
                                        "select s.id from SimulationSession s where s.environmentId = :env and s.status = 'ACTIVE' order by s.startedAt desc, s.id", String.class)
                                        .orElse(null)) : null;
                                var inc = op.equals("incident")
                                        ? generator.startMajorIncident(new io.mrta.simulator.incidents.MajorIncidentGenerator.Options(sessionId, who,
                                                step.hasNonNull("templateId") ? step.path("templateId").asString() : null, step.path("seed").asLong(),
                                                step.hasNonNull("difficulty") ? step.path("difficulty").asString() : null,
                                                step.hasNonNull("ticketCount") ? step.path("ticketCount").asInt() : null, null,
                                                step.hasNonNull("blocker") ? step.path("blocker").asBoolean() : null,
                                                step.hasNonNull("independentChance") ? step.path("independentChance").asDouble() : null))
                                        : generator.maybeStartMajorIncident(who, new io.mrta.simulator.scenarios.Rng(step.path("seed").asLong())::next);
                                if (inc == null) yield mapper.nullNode();
                                var o = mapper.createObjectNode().put("number", inc.getNumber()).put("scenarioId", inc.getScenarioId());
                                var arr = o.putArray("tickets");
                                tx.execute(x -> db.list("select t.number from Ticket t where t.environmentId = :env and t.majorIncidentId = :i order by t.number", String.class, "i",
                                        inc.getId())).forEach(arr::add);
                                yield o;
                            }
                            case "incidentLate" -> {
                                var generator = context.getBean(io.mrta.simulator.incidents.MajorIncidentGenerator.class);
                                var lifecycle = context.getBean(io.mrta.simulator.tickets.TicketLifecycleService.class);
                                var db = context.getBean(io.mrta.simulator.common.tenancy.Db.class);
                                var at = java.time.Instant.now().plusMillis(step.path("offsetMs").asLong());
                                tx.executeWithoutResult(x -> lifecycle.syncMajorIncidents(at));
                                generator.lateReports(at);
                                var arr = mapper.createArrayNode();
                                tx.executeWithoutResult(x -> {
                                    for (var i : db.list("from MajorIncident i where i.environmentId = :env order by i.number", io.mrta.simulator.domain.model.MajorIncident.class)) {
                                        var o = arr.addObject().put("number", i.getNumber()).put("status", i.getStatus());
                                        var ts = o.putArray("tickets");
                                        db.list("select t.number from Ticket t where t.environmentId = :env and t.majorIncidentId = :i order by t.number", String.class, "i", i.getId())
                                                .forEach(ts::add);
                                    }
                                });
                                yield arr;
                            }
                            case "closeIncidents" -> {
                                var db = context.getBean(io.mrta.simulator.common.tenancy.Db.class);
                                var infra = context.getBean(io.mrta.simulator.infra.InfrastructureService.class);
                                Integer n = tx.execute(x -> {
                                    db.update("update MajorIncident i set i.status = 'CLOSED' where i.environmentId = :env and i.status <> 'CLOSED'");
                                    return infra.resetInfrastructure();
                                });
                                yield mapper.getNodeFactory().numberNode(n);
                            }
                            default -> throw new IllegalArgumentException("unknown op " + op);
                        };
                        r.set("result", res);
                    } catch (io.mrta.simulator.common.api.ApiException e) {
                        r.put("error", e.getMessage());
                    }
                    continue;
                }
                String id = step.path("scenarioId").asString();
                var t = tx.execute(s -> engine.generateScenarioTicket(new io.mrta.simulator.scenarios.ScenarioEngine.GenerateOptions(actor, null,
                        new io.mrta.simulator.scenarios.Rng(step.path("seed").asLong()), null, java.util.List.of(id), false)));
                var r = results.addObject().put("scenarioId", id);
                if (t == null) r.putNull("ticket");
                else r.put("ticket", t.getNumber());
            }
            out.set("after", dump.dump(environmentId));
        }
        mapper.writeValue(Path.of(env.getRequiredProperty("mrta.generate.out")).toFile(), out);
        log.info("generate-scenarios: {} steps", plan.size());
    }

    /** Each open ticket gets every message in turn; the requester's reply is stored so later replies avoid repeats. */
    private tools.jackson.databind.node.ArrayNode replies(org.springframework.transaction.support.TransactionTemplate tx, io.mrta.simulator.simidentity.SimActor who,
            tools.jackson.databind.JsonNode bodies) {
        var db = context.getBean(io.mrta.simulator.common.tenancy.Db.class);
        var tickets = context.getBean(io.mrta.simulator.tickets.TicketService.class);
        var conversations = context.getBean(io.mrta.simulator.conversations.ConversationService.class);
        var out = mapper.createArrayNode();
        var list = tx.execute(s -> db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED' order by t.number",
                io.mrta.simulator.domain.model.Ticket.class));
        for (var t : list) {
            for (var b : bodies) {
                String body = b.asString();
                var o = tx.execute(s -> {
                    tickets.addComment(t.getId(), "TECHNICIAN", who.displayName(), body, "CUSTOMER", who);
                    var reply = conversations.generateEmployeeReply(t.getId(), "ANSWER").reply();
                    var follow = conversations.generateEmployeeReply(t.getId(), "FOLLOW_UP").reply();
                    db.persist(new io.mrta.simulator.domain.model.TicketComment(io.mrta.simulator.common.tenancy.Db.env(), io.mrta.simulator.common.ids.Ids.newId())
                            .setTicketId(t.getId()).setAuthorType("EMPLOYEE").setAuthorName("Requester").setBody(reply.text()).setVisibility("CUSTOMER"));
                    db.flush();
                    var x = mapper.createObjectNode().put("ticket", t.getNumber()).put("body", body).put("text", reply.text());
                    var intents = x.putArray("intents");
                    reply.intents().forEach(intents::add);
                    var actions = x.putArray("actions");
                    reply.actions().forEach(a -> actions.addObject().put("type", a.type()).put("deviceId", a.deviceId()));
                    if (reply.followUp() == null) x.putNull("followUp");
                    else x.putObject("followUp").put("reason", reply.followUp().reason()).put("deviceId", reply.followUp().deviceId());
                    x.put("follow", follow.text());
                    return x;
                });
                out.add(o);
            }
        }
        return out;
    }

    /** Only accounts at this reserved test domain (RFC 2606) are ever eligible: harness and acceptance-test accounts. */
    static final String TEST_DOMAIN = "@example.test";

    /**
     * Deletes the environments owned by {@value #TEST_DOMAIN} accounts, through the same path as the API's DELETE (data,
     * snapshot rows and files), as each environment's owner. Templates are never touched; the accounts themselves stay.
     * Dry run (lists only) unless --mrta.purge.execute=true.
     */
    private void purgeTestEnvironments(boolean execute) {
        var jdbc = context.getBean(org.springframework.jdbc.core.JdbcTemplate.class);
        var snapshots = context.getBean(io.mrta.simulator.snapshots.SnapshotService.class);
        var rows = jdbc.queryForList("""
                SELECT e.id, e.name, e.kind, a.id AS account_id, a.email, a.display_name, a.role
                FROM training_environment e JOIN platform_account a ON a.id = e.owner_account_id
                WHERE lower(a.email) LIKE ? AND e.kind <> 'TEMPLATE'
                  AND NOT EXISTS (SELECT 1 FROM environment_template t WHERE t.environment_id = e.id)
                ORDER BY a.email, e.created_at""", "%" + TEST_DOMAIN);
        int done = 0;
        int failed = 0;
        for (var r : rows) {
            String email = (String) r.get("email");
            if (!email.toLowerCase(java.util.Locale.ROOT).endsWith(TEST_DOMAIN)) throw new IllegalStateException("not a test account: " + email);
            if (!execute) {
                log.info("would delete {} {} \"{}\" ({})", r.get("kind"), r.get("id"), r.get("name"), email);
                continue;
            }
            var owner = new io.mrta.simulator.platform.auth.PlatformPrincipal((java.util.UUID) r.get("account_id"), email, (String) r.get("display_name"),
                    io.mrta.simulator.platform.account.PlatformRole.valueOf((String) r.get("role")));
            try {
                snapshots.deleteEnvironment((java.util.UUID) r.get("id"), owner, (String) r.get("name"));
                done++;
            } catch (RuntimeException e) {
                failed++;
                log.error("could not delete {} ({}): {}", r.get("id"), email, e.getMessage());
            }
        }
        log.info("purge-test-environments: {} eligible, {} deleted, {} failed{}", rows.size(), done, failed, execute ? "" : " (dry run)");
    }

    @Override
    public void run(ApplicationArguments args) {
        String tool = context.getEnvironment().getRequiredProperty("mrta.tool");
        int exit = 0;
        try {
            if (tool.equals("generate-scenarios")) {
                generateScenarios();
                System.exit(SpringApplication.exit(context, () -> 0));
                return;
            }
            if (tool.equals("purge-test-environments")) {
                purgeTestEnvironments(Boolean.parseBoolean(context.getEnvironment().getProperty("mrta.purge.execute", "false")));
                System.exit(SpringApplication.exit(context, () -> 0));
                return;
            }
            if (tool.equals("retention-review")) {
                context.getBean(io.mrta.simulator.platform.retention.RetentionReviewTool.class)
                        .run(Boolean.parseBoolean(context.getEnvironment().getProperty("mrta.retention.apply", "false")));
                System.exit(SpringApplication.exit(context, () -> 0));
                return;
            }
            if (tool.equals("account-cleanup")) {
                // One cleanup run now; dry run unless --mrta.retention.execute=true.
                boolean execute = Boolean.parseBoolean(context.getEnvironment().getProperty("mrta.retention.execute", "false"));
                context.getBean(io.mrta.simulator.platform.retention.AccountCleanupService.class).run(!execute);
                System.exit(SpringApplication.exit(context, () -> 0));
                return;
            }
            if (tool.equals("mail-test")) {
                // One message straight through the configured SMTP relay; exit code 0 only if the relay accepted it.
                String to = context.getEnvironment().getRequiredProperty("mrta.mail.test-to");
                String result = context.getBean(io.mrta.simulator.platform.mail.MailDispatcher.class).sendTest(to);
                log.info("mail-test: {}", result);
                System.out.println("mail-test: " + result);
                int code = result.startsWith("SENT") ? 0 : 1;
                System.exit(SpringApplication.exit(context, () -> code));
                return;
            }
            if (tool.equals("grant-platform-admin")) {
                // First-administrator bootstrap: promotes an existing account. Never creates one, never sets a password.
                String email = context.getEnvironment().getRequiredProperty("mrta.admin.email");
                context.getBean(io.mrta.simulator.platform.admin.PlatformAdminService.class).grantFromCommandLine(email);
                log.info("grant-platform-admin: the account is now a Platform Administrator (it takes effect on its next request)");
                System.exit(SpringApplication.exit(context, () -> 0));
                return;
            }
            if (tool.equals("validate-checks")) {
                validateChecks();
                System.exit(SpringApplication.exit(context, () -> 0));
                return;
            }
            Path source = Path.of(context.getEnvironment().getRequiredProperty("mrta.import.source"));
            BaselineTemplateService.Result result = switch (tool) {
                case "install-baseline" -> service.installBaseline(source,
                        context.getEnvironment().getProperty("mrta.import.description", "Baseline from the legacy seed"));
                case "import-developer" -> {
                    String email = context.getEnvironment().getRequiredProperty("mrta.import.owner-email");
                    var owner = accounts.findLiveByEmail(email)
                            .orElseThrow(() -> new IllegalArgumentException("No platform account " + email + ": register it first"));
                    yield service.importDeveloper(source, owner.getId(), "Developer environment (imported)");
                }
                default -> throw new IllegalArgumentException("Unknown tool " + tool);
            };
            long total = 0;
            for (var r : result.tables()) {
                total += r.importedRows();
                log.info("  {} {} rows (source {})", String.format("%-32s", r.table()), r.importedRows(), r.sourceRows());
            }
            log.info("{}: environment {} ready, {} tables, {} rows{}", tool, result.environmentId(), result.tables().size(), total,
                    result.version() > 0 ? ", baseline v" + result.version() : "");
        } catch (Exception e) {
            log.error("{} failed: {}", tool, e.getMessage(), e);
            exit = 1;
        }
        int code = exit;
        System.exit(SpringApplication.exit(context, () -> code));
    }
}
