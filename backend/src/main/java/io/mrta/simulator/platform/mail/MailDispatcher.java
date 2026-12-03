package io.mrta.simulator.platform.mail;

import jakarta.mail.internet.InternetAddress;
import java.time.Duration;
import java.util.concurrent.locks.ReentrantLock;
import java.time.Instant;
import java.util.Properties;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mail.javamail.JavaMailSenderImpl;
import org.springframework.mail.javamail.MimeMessageHelper;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * Delivers the outbox over SMTP (mrta.mail.smtp.*). Without a host nothing is sent: the mail stays in the outbox, where
 * the development outbox page shows it. Sent mail keeps its row (to, subject, time) but loses its body. Rows older than
 * mrta.mail.retention are removed either way. Up to 5 attempts per message; failures are logged without the body.
 */
@Component
public class MailDispatcher {

    private static final Logger log = LoggerFactory.getLogger(MailDispatcher.class);
    private static final int MAX_ATTEMPTS = 5;

    private final JdbcClient jdbc;
    private final JavaMailSenderImpl sender;
    private final String from;
    private final Duration retention;
    private final ReentrantLock lock = new ReentrantLock();

    public MailDispatcher(JdbcClient jdbc, @Value("${mrta.mail.from}") String from, @Value("${mrta.mail.smtp.host:}") String host,
            @Value("${mrta.mail.smtp.port:587}") int port, @Value("${mrta.mail.smtp.username:}") String username,
            @Value("${mrta.mail.smtp.password:}") String password, @Value("${mrta.mail.smtp.starttls:true}") boolean starttls,
            @Value("${mrta.mail.retention:P2D}") Duration retention) {
        this.jdbc = jdbc;
        this.from = from;
        this.retention = retention;
        if (host == null || host.isBlank()) {
            this.sender = null;
            log.info("Mail: no SMTP host configured; mail stays in the outbox");
        } else {
            JavaMailSenderImpl s = new JavaMailSenderImpl();
            s.setHost(host);
            s.setPort(port);
            if (!username.isBlank()) {
                s.setUsername(username);
                s.setPassword(password);
            }
            Properties p = s.getJavaMailProperties();
            p.put("mail.smtp.auth", String.valueOf(!username.isBlank()));
            p.put("mail.smtp.starttls.enable", String.valueOf(starttls));
            p.put("mail.smtp.starttls.required", String.valueOf(starttls));
            p.put("mail.smtp.connectiontimeout", "10000");
            p.put("mail.smtp.timeout", "10000");
            p.put("mail.smtp.writetimeout", "10000");
            // Message-IDs and the SMTP greeting otherwise carry this machine's own host name (its network's DNS name).
            String address = senderAddress(from);
            p.put("mail.from", address);
            p.put("mail.smtp.localhost", address.substring(address.indexOf('@') + 1));
            this.sender = s;
            log.info("Mail: SMTP {}:{} (STARTTLS {})", host, port, starttls);
        }
    }

    /**
     * Sends one test message straight away (not through the outbox) and reports what happened, for the mail-test tool:
     * proves the relay accepts this server's credentials and sender before verification is made mandatory.
     * The error text never contains the password (JavaMail doesn't echo it).
     */
    public String sendTest(String to) {
        if (sender == null) return "NOT CONFIGURED: MRTA_SMTP_HOST is empty, so mail stays in the outbox and is never sent.";
        try {
            sender.testConnection();
            var message = sender.createMimeMessage();
            var helper = new MimeMessageHelper(message, false, "UTF-8");
            helper.setFrom(new InternetAddress(from));
            helper.setTo(to);
            helper.setSubject(io.mrta.simulator.common.Product.NAME + ": test message");
            helper.setText("""
                    This is a test message from %s.

                    If you are reading it, outgoing mail works: email verification, password resets and inactivity
                    reminders will be delivered.
                    """.formatted(io.mrta.simulator.common.Product.NAME), false);
            sender.send(message);
            return "SENT: the relay accepted the message (check the inbox, and the spam folder, of the recipient).";
        } catch (Exception e) {
            return "FAILED: " + e.getClass().getSimpleName() + ": " + e.getMessage();
        }
    }

    /** The bare address of {@code from} ("Name <a@b>" → "a@b"); a@localhost if it has none. */
    static String senderAddress(String from) {
        try {
            String a = new InternetAddress(from).getAddress();
            if (a != null && a.indexOf('@') > 0 && a.indexOf('@') < a.length() - 1) {
                return a;
            }
        } catch (Exception e) {
            // fall through
        }
        return "no-reply@localhost";
    }

    public boolean smtpConfigured() {
        return sender != null;
    }

    private record Pending(UUID id, String to, String subject, String body, int attempts) {
    }

    /**
     * Sends pending mail. Serialized: rows aren't claimed before sending, so two overlapping passes (the scheduler and a
     * manual call, as in MailDispatchIT) would both send the same message. The second pass waits and then only sees
     * what is still PENDING. One backend instance is the deployment model; several would need a row claim.
     * A ReentrantLock, not synchronized: on Java 21 a virtual thread that blocks inside synchronized (here: waiting for a
     * transaction slot, then JDBC) pins its carrier, and a few pinned waiters stall every request (ConcurrentTraineesIT).
     */
    @Scheduled(fixedDelayString = "${mrta.mail.dispatch-interval:PT15S}", initialDelayString = "PT10S")
    public void dispatch() {
        lock.lock();
        try {
            dispatchSerialized();
        } finally {
            lock.unlock();
        }
    }

    private void dispatchSerialized() {
        jdbc.sql("DELETE FROM platform_mail_outbox WHERE created_at < ?").param(java.sql.Timestamp.from(Instant.now().minus(retention))).update();
        if (sender == null) return;
        var batch = jdbc.sql("""
                SELECT id, to_address, subject, body, attempts FROM platform_mail_outbox
                WHERE status = 'PENDING' ORDER BY created_at LIMIT 20""")
                .query((rs, i) -> new Pending(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3), rs.getString(4), rs.getInt(5))).list();
        for (Pending m : batch) {
            try {
                var message = sender.createMimeMessage();
                var helper = new MimeMessageHelper(message, false, "UTF-8");
                helper.setFrom(new InternetAddress(from));
                helper.setTo(m.to());
                helper.setSubject(m.subject());
                helper.setText(m.body(), false);
                sender.send(message);
                jdbc.sql("UPDATE platform_mail_outbox SET status = 'SENT', sent_at = now(), body = NULL, attempts = attempts + 1, last_error = NULL WHERE id = ?")
                        .param(m.id()).update();
            } catch (Exception e) {
                String status = m.attempts() + 1 >= MAX_ATTEMPTS ? "FAILED" : "PENDING";
                String error = e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage());
                jdbc.sql("UPDATE platform_mail_outbox SET attempts = attempts + 1, status = ?, last_error = ? WHERE id = ?")
                        .params(status, error.length() > 500 ? error.substring(0, 500) : error, m.id()).update();
                log.warn("Mail {} to {} not sent (attempt {}): {}", m.id(), m.to(), m.attempts() + 1, error);
            }
        }
    }
}
