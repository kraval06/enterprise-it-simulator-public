package io.mrta.simulator.platform.retention;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;

/**
 * Runs the account cleanup on mrta.retention.schedule (cron, UTC; every 15 minutes by default). Not in command-line tool
 * processes, and off with mrta.retention.scheduler-enabled=false (the integration tests drive it with a controlled
 * clock instead). The lease inside the service keeps runs from overlapping, here or across instances.
 */
@Configuration
@EnableScheduling
@ConditionalOnExpression("${mrta.retention.scheduler-enabled:true} and '${mrta.tool:}' == ''")
class AccountCleanupScheduler {

    private static final Logger log = LoggerFactory.getLogger(AccountCleanupScheduler.class);

    private final AccountCleanupService cleanup;

    AccountCleanupScheduler(AccountCleanupService cleanup) {
        this.cleanup = cleanup;
    }

    @Scheduled(cron = "${mrta.retention.schedule:0 */15 * * * *}", zone = "UTC")
    void run() {
        try {
            cleanup.run();
        } catch (RuntimeException e) {
            log.error("Account cleanup run failed; the next run resumes", e);
        }
    }
}
