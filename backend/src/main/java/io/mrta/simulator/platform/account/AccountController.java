package io.mrta.simulator.platform.account;

import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSession;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import java.time.Instant;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** The signed-in person's own platform account. */
@RestController
@RequestMapping("/api/v1/account")
class AccountController {

    record AccountView(String id, String email, String displayName, String role, boolean emailVerified, Instant createdAt) {
        static AccountView of(PlatformAccount a) {
            return new AccountView(a.getId().toString(), a.getEmail(), a.getDisplayName(), a.getRole().name(), a.getEmailVerifiedAt() != null,
                    a.getCreatedAt());
        }
    }

    record Rename(@NotBlank String displayName) {
    }

    record DeleteRequest(@NotBlank String password, @NotBlank String confirmation) {
    }

    private final AccountService service;

    AccountController(AccountService service) {
        this.service = service;
    }

    @GetMapping
    AccountView get() {
        return AccountView.of(service.get(CurrentPlatformUser.require()));
    }

    /** The new name shows on the next request (AccountSessionFilter refreshes the session). */
    @PatchMapping
    AccountView rename(@Valid @RequestBody Rename body, HttpServletRequest req) {
        AccountView view = AccountView.of(service.rename(CurrentPlatformUser.require(), body.displayName()));
        HttpSession session = req.getSession(false);
        if (session != null) session.removeAttribute(io.mrta.simulator.platform.auth.AccountSessionFilter.CHECKED_KEY);
        return view;
    }

    @DeleteMapping
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void delete(@Valid @RequestBody DeleteRequest body, HttpServletRequest req) {
        service.delete(CurrentPlatformUser.require(), body.password(), body.confirmation(), req.getRemoteAddr());
        HttpSession session = req.getSession(false);
        if (session != null) session.invalidate();
        SecurityContextHolder.clearContext();
    }
}
