package io.mrta.simulator.platform.auth;

import io.mrta.simulator.environments.EnvironmentDtos.EnvironmentView;
import io.mrta.simulator.environments.ProvisioningService;
import io.mrta.simulator.platform.account.PlatformAccount;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.context.SecurityContextRepository;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/auth")
class AuthController {

    record RegisterRequest(@NotBlank @Email @Size(max = 254) String email, @NotBlank @Size(max = 80) String displayName,
            @NotBlank String password) {
    }

    record LoginRequest(@NotBlank String email, @NotBlank String password) {
    }

    record ChangePasswordRequest(@NotBlank String currentPassword, @NotBlank String newPassword) {
    }

    record EmailRequest(@NotBlank @Size(max = 254) String email) {
    }

    record TokenRequest(@NotBlank @Size(max = 100) String token) {
    }

    record ResetRequest(@NotBlank @Size(max = 100) String token, @NotBlank String newPassword) {
    }

    /**
     * guest: a temporary demo account (expiresAt is when it and its environment are deleted). For registered accounts,
     * lastActivityAt is the last qualifying activity and retention describes the inactivity policy as it applies to them.
     */
    record Me(String accountId, String email, String displayName, String role, String activeEnvironmentId, boolean emailVerified,
            boolean guest, java.time.Instant expiresAt, java.time.Instant lastActivityAt, Retention retention) {
    }

    /**
     * applies: the account can be deleted for inactivity; exemptReason says why not (administrator, developer data,
     * account from before the policy that hasn't been initialized yet); deletionAfter: when that happens without activity.
     */
    record Retention(long inactivityDays, boolean applies, String exemptReason, java.time.Instant deletionAfter) {
    }

    /** verificationRequired: the account must confirm its address before it can sign in (it is not signed in yet). */
    record Registered(Me account, EnvironmentView environment, boolean verificationRequired) {
    }

    private final AuthService auth;
    private final ProvisioningService provisioning;

    private final io.mrta.simulator.environments.EnvironmentService environments;
    private final io.mrta.simulator.platform.retention.RetentionPolicy policy;
    private final java.time.Clock clock;
    private final PlatformSignIn sessions;

    AuthController(AuthService auth, ProvisioningService provisioning, io.mrta.simulator.environments.EnvironmentService environments,
            io.mrta.simulator.platform.retention.RetentionPolicy policy,
            java.time.Clock clock, PlatformSignIn sessions) {
        this.sessions = sessions;
        this.environments = environments;
        this.policy = policy;
        this.clock = clock;
        this.auth = auth;
        this.provisioning = provisioning;
    }

    private Me me(PlatformPrincipal p, String activeEnvironmentId) {
        var a = auth.account(p.accountId()).orElseThrow(() -> new io.mrta.simulator.common.api.ApiException(HttpStatus.UNAUTHORIZED,
                "unauthenticated", "Sign in again"));
        var status = policy.statusOf(a);
        Retention retention = a.isGuest() ? null
                : new Retention(policy.threshold().toDays(), status.applies(), status.exemptReason(), status.deletionAfter());
        return new Me(p.accountId().toString(), a.isGuest() ? null : p.email(), p.displayName(), p.role().name(), activeEnvironmentId,
                a.getEmailVerifiedAt() != null, a.isGuest(), a.getExpiresAt(), a.isGuest() ? null : a.getLastActivityAt(), retention);
    }

    /**
     * Sets the XSRF-TOKEN cookie. The frontend calls it once, then echoes the cookie's value
     * in the X-XSRF-TOKEN header on every unsafe request (double-submit).
     */
    @GetMapping("/csrf")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void csrf(CsrfToken token) {
        token.getToken(); // loading the deferred token writes the cookie
    }

    /** Creates the account, signs it in and provisions its private environment (step 10 of the spec). */
    @PostMapping("/register")
    @ResponseStatus(HttpStatus.CREATED)
    Registered register(@Valid @RequestBody RegisterRequest body, HttpServletRequest req, HttpServletResponse res) {
        PlatformAccount account = auth.register(body.email(), body.displayName(), body.password(), req.getRemoteAddr());
        PlatformPrincipal principal = new PlatformPrincipal(account.getId(), account.getEmail(), account.getDisplayName(), account.getRole());
        // The environment is prepared either way, so it is ready once the address is confirmed.
        var env = provisioning.createFor(principal, account.getDisplayName() + "'s organization");
        if (auth.requireVerifiedEmail()) {
            return new Registered(me(principal, null), EnvironmentView.of(env), true);
        }
        sessions.signIn(principal, req, res);
        activateIfOnlyOne(principal, req);
        return new Registered(me(principal, active(req)), EnvironmentView.of(env), false);
    }

    @PostMapping("/login")
    Me login(@Valid @RequestBody LoginRequest body, HttpServletRequest req, HttpServletResponse res) {
        PlatformPrincipal principal = auth.authenticate(body.email(), body.password(), req.getRemoteAddr());
        sessions.signIn(principal, req, res);
        activateIfOnlyOne(principal, req);
        return me(principal, active(req));
    }

    /** Confirms the address from the link in the verification mail. */
    @PostMapping("/verify-email")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void verifyEmail(@Valid @RequestBody TokenRequest body, HttpServletRequest req) {
        auth.verifyEmail(body.token(), req.getRemoteAddr());
    }

    /** Mails a new verification link (if the address has an unverified account). Always 202. */
    @PostMapping("/verify-email/resend")
    @ResponseStatus(HttpStatus.ACCEPTED)
    void resendVerification(@Valid @RequestBody EmailRequest body, HttpServletRequest req) {
        auth.resendVerification(body.email(), req.getRemoteAddr());
    }

    /** "Forgot password": mails a reset link (if the address has an account). Always 202. */
    @PostMapping("/password-reset/request")
    @ResponseStatus(HttpStatus.ACCEPTED)
    void requestPasswordReset(@Valid @RequestBody EmailRequest body, HttpServletRequest req) {
        auth.requestPasswordReset(body.email(), req.getRemoteAddr());
    }

    /** Sets a new password from the reset link. Every session of the account ends; sign in again. */
    @PostMapping("/password-reset/confirm")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void resetPassword(@Valid @RequestBody ResetRequest body, HttpServletRequest req) {
        auth.resetPassword(body.token(), body.newPassword(), req.getRemoteAddr());
    }

    /** Convenience: a trainee with exactly one ready environment starts in it. */
    private void activateIfOnlyOne(PlatformPrincipal principal, HttpServletRequest req) {
        var ready = environments.listOwned(principal).stream()
                .filter(e -> e.getStatus() == io.mrta.simulator.environments.EnvironmentStatus.READY).toList();
        if (ready.size() == 1) {
            req.getSession().setAttribute(io.mrta.simulator.environments.ActiveEnvironment.SESSION_KEY, ready.get(0).getId());
        }
    }

    private static String active(HttpServletRequest req) {
        HttpSession s = req.getSession(false);
        Object v = s == null ? null : s.getAttribute(io.mrta.simulator.environments.ActiveEnvironment.SESSION_KEY);
        return v == null ? null : v.toString();
    }

    @PostMapping("/logout")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void logout(HttpServletRequest req) {
        HttpSession session = req.getSession(false);
        if (session != null) {
            session.invalidate(); // also ends every simulated session (they live in it)
        }
        SecurityContextHolder.clearContext();
    }

    /** Changes the signed-in account's password; the session gets a new id (simulated sign-ins in it are kept). */
    @PostMapping("/password")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void changePassword(@Valid @RequestBody ChangePasswordRequest body, HttpServletRequest req) {
        int epoch = auth.changePassword(CurrentPlatformUser.require(), body.currentPassword(), body.newPassword(), req.getRemoteAddr());
        req.changeSessionId();
        req.getSession().setAttribute(AccountSessionFilter.EPOCH_KEY, epoch); // this session stays; the others end
    }

    @GetMapping("/me")
    Me me(HttpServletRequest req) {
        return me(CurrentPlatformUser.require(), active(req));
    }

}
