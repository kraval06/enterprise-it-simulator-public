package io.mrta.simulator.platform.auth;

import io.mrta.simulator.common.Product;
import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.platform.account.AccountTokenService;
import io.mrta.simulator.platform.account.AccountTokenService.Purpose;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.mail.MailOutbox;
import java.time.Duration;
import java.time.Instant;
import java.util.Locale;
import java.util.Optional;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Platform registration, sign-in, email verification and password recovery. Passwords are bcrypt via Spring's delegating
 * encoder ({bcrypt} prefix). Requests that start from an email address (resend verification, forgotten password) always
 * answer the same way, so they don't reveal which addresses have accounts.
 */
@Service
public class AuthService {

    public static final int MIN_PASSWORD = 12;
    public static final int MAX_PASSWORD = 128;
    static final Duration VERIFY_TTL = Duration.ofHours(24);
    static final Duration RESET_TTL = Duration.ofHours(1);

    private final PlatformAccountRepository accounts;
    private final LoginRateLimiter limiter;
    private final PlatformAuditService audit;
    private final PasswordEncoder encoder = PasswordEncoderFactories.createDelegatingPasswordEncoder();
    private final String dummyHash = encoder.encode("timing-equaliser-not-a-password");
    private final int registerPerIp;
    private final int loginPerIp;
    private final int loginPerEmail;
    private final AccountTokenService tokens;
    private final io.mrta.simulator.platform.account.AccountActivityService activity;
    private final java.time.Clock clock;
    private final MailOutbox mail;
    private final String origin;
    private final boolean requireVerifiedEmail;

    public AuthService(PlatformAccountRepository accounts, LoginRateLimiter limiter, PlatformAuditService audit, AccountTokenService tokens,
            MailOutbox mail, io.mrta.simulator.platform.account.AccountActivityService activity, java.time.Clock clock,
            @Value("${mrta.frontend-origin}") String origin,
            @Value("${mrta.auth.require-verified-email:false}") boolean requireVerifiedEmail,
            @Value("${mrta.auth.limits.register-per-ip:5}") int registerPerIp,
            @Value("${mrta.auth.limits.login-per-ip:30}") int loginPerIp,
            @Value("${mrta.auth.limits.login-per-email:10}") int loginPerEmail) {
        this.accounts = accounts;
        this.limiter = limiter;
        this.audit = audit;
        this.tokens = tokens;
        this.activity = activity;
        this.clock = clock;
        this.mail = mail;
        this.origin = origin.replaceAll("/+$", "");
        this.requireVerifiedEmail = requireVerifiedEmail;
        this.registerPerIp = registerPerIp;
        this.loginPerIp = loginPerIp;
        this.loginPerEmail = loginPerEmail;
    }

    public boolean requireVerifiedEmail() {
        return requireVerifiedEmail;
    }

    /** The hash of a random secret nobody ever sees: for deleted accounts. */
    public String unusableHash() {
        byte[] secret = new byte[32];
        new java.security.SecureRandom().nextBytes(secret);
        return encoder.encode(java.util.HexFormat.of().formatHex(secret));
    }

    @Transactional(readOnly = true)
    public boolean emailVerified(UUID accountId) {
        return accounts.findById(accountId).map(a -> a.getEmailVerifiedAt() != null).orElse(false);
    }

    /** The account's current session epoch (stored in a session at sign-in; AccountSessionFilter compares it). */
    @Transactional(readOnly = true)
    public int sessionEpoch(UUID accountId) {
        return accounts.findById(accountId).map(PlatformAccount::getSessionEpoch).orElse(-1);
    }

    public boolean passwordMatches(PlatformAccount a, String password) {
        return encoder.matches(password == null ? "" : password, a.getPasswordHash());
    }

    public static String normalizeEmail(String email) {
        return email == null ? "" : email.trim().toLowerCase(Locale.ROOT);
    }

    @Transactional
    public PlatformAccount register(String email, String displayName, String password, String remoteAddr) {
        if (!limiter.tryAcquire("register:ip:" + remoteAddr, registerPerIp)) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many sign-ups from this address. Try again later.");
        }
        String normalized = normalizeEmail(email);
        checkPassword(password, normalized);
        if (accounts.findLiveByEmail(normalized).isPresent()) {
            throw ApiException.conflict("email_taken", "An account with this email already exists");
        }
        PlatformAccount fresh = new PlatformAccount(normalized, displayName.trim(), encoder.encode(password), PlatformRole.TRAINEE);
        fresh.applyRetentionFrom(clock.instant()); // new accounts are under the inactivity policy from the start
        PlatformAccount account = accounts.saveAndFlush(fresh);
        activity.record(account.getId()); // registering is the first qualifying activity
        sendVerification(account);
        audit.record(account.getId(), "ACCOUNT_REGISTER", "PlatformAccount", account.getId().toString(), true, remoteAddr, null);
        return account;
    }

    /**
     * Verifies credentials. Every failure looks the same to the caller ("Invalid email or password"). A successful
     * interactive sign-in is qualifying activity, recorded in the same transaction: an account whose automatic deletion
     * has already begun can't sign in (the cleanup holds the account row while it decides, so the two can't interleave).
     */
    @Transactional
    public PlatformPrincipal authenticate(String email, String password, String remoteAddr) {
        String normalized = normalizeEmail(email);
        if (!limiter.tryAcquire("login:ip:" + remoteAddr, loginPerIp) || !limiter.tryAcquire("login:email:" + normalized, loginPerEmail)) {
            audit.record(null, "LOGIN_RATE_LIMITED", "PlatformAccount", normalized, false, remoteAddr, null);
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many sign-in attempts. Try again later.");
        }
        Optional<PlatformAccount> found = accounts.findLiveByEmail(normalized);
        boolean ok = encoder.matches(password == null ? "" : password, found.map(PlatformAccount::getPasswordHash).orElse(dummyHash));
        if (!ok || found.isEmpty() || found.get().isGuest() || !found.get().canSignIn(clock.instant())) {
            audit.record(found.map(PlatformAccount::getId).orElse(null), "LOGIN", "PlatformAccount", normalized, false, remoteAddr, null);
            throw new ApiException(HttpStatus.UNAUTHORIZED, "invalid_credentials", "Invalid email or password");
        }
        PlatformAccount a = found.get();
        if (requireVerifiedEmail && a.getEmailVerifiedAt() == null) {
            // Only after the password matched: an unverified address isn't revealed to someone guessing.
            audit.record(a.getId(), "LOGIN", "PlatformAccount", a.getId().toString(), false, remoteAddr, "email not verified");
            throw new ApiException(HttpStatus.FORBIDDEN, "email_not_verified",
                    "Confirm your email address first: use the link we sent you, or ask for a new one.");
        }
        jdbcLock(a.getId());
        if (!activity.record(a.getId())) {
            audit.record(a.getId(), "LOGIN", "PlatformAccount", a.getId().toString(), false, remoteAddr, "account unavailable");
            throw new ApiException(HttpStatus.UNAUTHORIZED, "invalid_credentials", "Invalid email or password");
        }
        limiter.reset("login:email:" + normalized);
        audit.record(a.getId(), "LOGIN", "PlatformAccount", a.getId().toString(), true, remoteAddr, null);
        return new PlatformPrincipal(a.getId(), a.getEmail(), a.getDisplayName(), a.getRole());
    }

    /**
     * Changes the signed-in account's own password. The current password is required (and rate limited like sign-in),
     * so a session left open on a shared computer can't be used to take the account over.
     */
    @Transactional
    public int changePassword(PlatformPrincipal principal, String currentPassword, String newPassword, String remoteAddr) {
        if (!limiter.tryAcquire("password:account:" + principal.accountId(), loginPerEmail)) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many attempts. Try again later.");
        }
        PlatformAccount a = accounts.findById(principal.accountId()).filter(PlatformAccount::canSignIn)
                .orElseThrow(() -> new ApiException(HttpStatus.UNAUTHORIZED, "unauthenticated", "Sign in again"));
        if (!encoder.matches(currentPassword == null ? "" : currentPassword, a.getPasswordHash())) {
            audit.record(a.getId(), "PASSWORD_CHANGE", "PlatformAccount", a.getId().toString(), false, remoteAddr, null);
            throw ApiException.badRequest("invalid_current_password", "Your current password is incorrect");
        }
        checkPassword(newPassword, a.getEmail());
        if (encoder.matches(newPassword, a.getPasswordHash())) {
            throw ApiException.badRequest("same_password", "Choose a password different from your current one");
        }
        a.changePasswordHash(encoder.encode(newPassword));
        a.endAllSessions(); // other browsers signed in with the old password; the caller's own session is kept (controller)
        accounts.saveAndFlush(a);
        limiter.reset("password:account:" + principal.accountId());
        audit.record(a.getId(), "PASSWORD_CHANGE", "PlatformAccount", a.getId().toString(), true, remoteAddr, null);
        return a.getSessionEpoch();
    }

    // ── email verification ──────────────────────────────────────────────────────

    private void sendVerification(PlatformAccount a) {
        String token = tokens.issue(a.getId(), Purpose.VERIFY_EMAIL, VERIFY_TTL);
        mail.enqueue(a.getEmail(), "Confirm your email address", """
                Hello %s,

                Confirm the email address of your {product} training account by opening this link:

                %s/platform/verify-email?token=%s

                The link works once and expires in 24 hours. If you didn't create this account, ignore this message.
                """.formatted(a.getDisplayName(), origin, token).replace("{product}", Product.NAME));
    }

    /** Sends a new link if the address belongs to a live, unverified account. Same answer either way. */
    @Transactional
    public void resendVerification(String email, String remoteAddr) {
        String normalized = normalizeEmail(email);
        if (!limiter.tryAcquire("mail:ip:" + remoteAddr, loginPerEmail) || !limiter.tryAcquire("mail:email:" + normalized, 3)) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many requests. Try again later.");
        }
        accounts.findLiveByEmail(normalized).filter(a -> a.getEmailVerifiedAt() == null && a.canSignIn()).ifPresent(a -> {
            sendVerification(a);
            audit.record(a.getId(), "EMAIL_VERIFICATION_SENT", "PlatformAccount", a.getId().toString(), true, remoteAddr, null);
        });
    }

    @Transactional
    public void verifyEmail(String token, String remoteAddr) {
        UUID accountId = tokens.consume(token, Purpose.VERIFY_EMAIL)
                .orElseThrow(() -> ApiException.badRequest("invalid_token", "This link is invalid or has expired. Ask for a new one."));
        PlatformAccount a = accounts.findById(accountId).filter(PlatformAccount::canSignIn)
                .orElseThrow(() -> ApiException.badRequest("invalid_token", "This link is invalid or has expired. Ask for a new one."));
        a.markEmailVerified(Instant.now());
        accounts.save(a);
        audit.record(a.getId(), "EMAIL_VERIFIED", "PlatformAccount", a.getId().toString(), true, remoteAddr, null);
    }

    // ── password reset ──────────────────────────────────────────────────────────

    /** Mails a one-hour reset link if the address belongs to a live account. Same answer either way. */
    @Transactional
    public void requestPasswordReset(String email, String remoteAddr) {
        String normalized = normalizeEmail(email);
        if (!limiter.tryAcquire("mail:ip:" + remoteAddr, loginPerEmail) || !limiter.tryAcquire("reset:email:" + normalized, 3)) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many requests. Try again later.");
        }
        var found = accounts.findLiveByEmail(normalized).filter(PlatformAccount::canSignIn);
        found.ifPresent(a -> {
            String token = tokens.issue(a.getId(), Purpose.RESET_PASSWORD, RESET_TTL);
            mail.enqueue(a.getEmail(), "Reset your password", """
                    Hello %s,

                    Someone (hopefully you) asked to reset the password of your {product} training account.
                    Choose a new password here:

                    %s/platform/reset-password?token=%s

                    The link works once and expires in 1 hour. If you didn't ask for this, ignore this message: your
                    password stays the same.
                    """.formatted(a.getDisplayName(), origin, token).replace("{product}", Product.NAME));
        });
        audit.record(found.map(PlatformAccount::getId).orElse(null), "PASSWORD_RESET_REQUESTED", "PlatformAccount",
                found.map(a -> a.getId().toString()).orElse(null), found.isPresent(), remoteAddr, null);
    }

    /** Sets a new password from a reset link. Ends every session of the account; the address counts as verified. */
    @Transactional
    public void resetPassword(String token, String newPassword, String remoteAddr) {
        if (!limiter.tryAcquire("reset:ip:" + remoteAddr, loginPerIp)) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many requests. Try again later.");
        }
        // Check the password before using up the link, so a too-short password doesn't waste it.
        if (newPassword == null || newPassword.length() < MIN_PASSWORD || newPassword.length() > MAX_PASSWORD) {
            throw ApiException.badRequest("weak_password", "Password must be " + MIN_PASSWORD + "–" + MAX_PASSWORD + " characters");
        }
        UUID accountId = tokens.consume(token, Purpose.RESET_PASSWORD)
                .orElseThrow(() -> ApiException.badRequest("invalid_token", "This link is invalid or has expired. Ask for a new one."));
        PlatformAccount a = accounts.findById(accountId).filter(PlatformAccount::canSignIn)
                .orElseThrow(() -> ApiException.badRequest("invalid_token", "This link is invalid or has expired. Ask for a new one."));
        checkPassword(newPassword, a.getEmail());
        a.changePasswordHash(encoder.encode(newPassword));
        a.markEmailVerified(Instant.now()); // the link reached the inbox: the address is theirs
        a.endAllSessions();
        accounts.save(a);
        limiter.reset("login:email:" + a.getEmail());
        mail.enqueue(a.getEmail(), "Your password was changed", """
                Hello %s,

                The password of your {product} training account was just reset, and every signed-in browser was
                signed out. If this wasn't you, reset it again at %s/platform/forgot-password and tell the administrator.
                """.formatted(a.getDisplayName(), origin).replace("{product}", Product.NAME));
        audit.record(a.getId(), "PASSWORD_RESET", "PlatformAccount", a.getId().toString(), true, remoteAddr, null);
    }

    /** The account behind a session (for its own settings page). */
    @Transactional(readOnly = true)
    public java.util.Optional<PlatformAccount> account(java.util.UUID id) {
        return accounts.findById(id);
    }

    /**
     * Takes the account row's lock for the rest of the transaction: the inactivity cleanup takes the same lock to decide,
     * so a sign-in either lands before the decision (and the account is kept) or after it (and is refused).
     */
    private void jdbcLock(java.util.UUID accountId) {
        accounts.lockById(accountId);
    }

    static void checkPassword(String password, String email) {
        if (password == null || password.length() < MIN_PASSWORD || password.length() > MAX_PASSWORD) {
            throw ApiException.badRequest("weak_password", "Password must be " + MIN_PASSWORD + "–" + MAX_PASSWORD + " characters");
        }
        if (password.toLowerCase(Locale.ROOT).contains(email.split("@")[0]) && email.split("@")[0].length() >= 4) {
            throw ApiException.badRequest("weak_password", "Password must not contain your email name");
        }
    }
}
