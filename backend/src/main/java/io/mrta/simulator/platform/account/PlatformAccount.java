package io.mrta.simulator.platform.account;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import java.util.UUID;

/** A real person who signs in to the hosted simulator. Not part of any simulated organization. */
@Entity
@Table(name = "platform_account")
public class PlatformAccount {

    @Id
    private UUID id;

    @Column(nullable = false)
    private String email;

    @Column(name = "display_name", nullable = false)
    private String displayName;

    @Column(name = "password_hash", nullable = false)
    private String passwordHash;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private PlatformRole role;

    @Column(name = "email_verified_at")
    private Instant emailVerifiedAt;

    @Column(name = "disabled_at")
    private Instant disabledAt;

    @Column(name = "deleted_at")
    private Instant deletedAt;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Column(name = "session_epoch", nullable = false)
    private int sessionEpoch;

    /** Guests only: when the account and everything it owns is deleted. */
    @Column(name = "expires_at")
    private Instant expiresAt;

    /** The last qualifying activity (AccountActivityService). Written with SQL, never through this entity. */
    @Column(name = "last_activity_at", insertable = false, updatable = false)
    private Instant lastActivityAt;

    /** When the inactivity policy started applying; null = not subject to it (accounts from before the policy). */
    // Set once at registration; later changes (the initialization tool) are SQL, so an entity save never undoes them.
    @Column(name = "retention_applies_from", updatable = false)
    private Instant retentionAppliesFrom;

    @Column(name = "retention_exempt", nullable = false, updatable = false)
    private boolean retentionExempt;

    /** Set when automatic deletion (inactivity or guest expiry) began; the account can no longer sign in. */
    @Column(name = "deletion_started_at", insertable = false, updatable = false)
    private Instant deletionStartedAt;

    @Version
    private long version;

    protected PlatformAccount() {
    }

    public PlatformAccount(String email, String displayName, String passwordHash, PlatformRole role) {
        this.id = UUID.randomUUID();
        this.email = email;
        this.displayName = displayName;
        this.passwordHash = passwordHash;
        this.role = role;
        this.createdAt = Instant.now();
        this.updatedAt = this.createdAt;
    }

    /** A temporary guest account: no address or password; it expires. */
    public static PlatformAccount guest(Instant now, java.time.Duration ttl, String unusableHash) {
        PlatformAccount a = new PlatformAccount();
        a.id = UUID.randomUUID();
        a.email = "guest-" + a.id + "@guest.invalid";
        a.displayName = "Guest";
        a.passwordHash = unusableHash;
        a.role = PlatformRole.GUEST;
        a.createdAt = now;
        a.updatedAt = now;
        a.expiresAt = now.plus(ttl);
        return a;
    }

    /** A new registration: the inactivity policy applies from the start. */
    public void applyRetentionFrom(Instant when) {
        this.retentionAppliesFrom = when;
    }

    public boolean canSignIn() {
        return canSignIn(Instant.now());
    }

    public boolean canSignIn(Instant now) {
        return disabledAt == null && deletedAt == null && deletionStartedAt == null && (expiresAt == null || now.isBefore(expiresAt));
    }

    public boolean isGuest() {
        return role == PlatformRole.GUEST;
    }

    public void changePasswordHash(String hash) {
        this.passwordHash = hash;
        this.updatedAt = Instant.now();
    }

    /** Ends every session signed in before now (AccountSessionFilter compares the epoch stored at sign-in). */
    public void endAllSessions() {
        this.sessionEpoch++;
        this.updatedAt = Instant.now();
    }

    public void markEmailVerified(Instant when) {
        if (this.emailVerifiedAt == null) {
            this.emailVerifiedAt = when;
            this.updatedAt = when;
        }
    }

    public void rename(String displayName) {
        this.displayName = displayName;
        this.updatedAt = Instant.now();
    }

    public void changeRole(PlatformRole role) {
        this.role = role;
        this.updatedAt = Instant.now();
    }

    public void disable(Instant when) {
        this.disabledAt = when;
        endAllSessions();
    }

    public void enable() {
        this.disabledAt = null;
        this.updatedAt = Instant.now();
    }

    /**
     * Soft delete: the row stays (platform audit history and environment ownership records refer to it by id) but
     * carries no personal data and can never sign in. The address becomes free for a new registration.
     */
    public void anonymizeAndDelete(Instant when, String unusableHash) {
        this.deletedAt = when;
        this.email = "deleted-" + id + "@deleted.invalid";
        this.displayName = "Deleted account";
        this.passwordHash = unusableHash;
        endAllSessions();
    }

    public Instant getExpiresAt() {
        return expiresAt;
    }

    public Instant getLastActivityAt() {
        return lastActivityAt;
    }

    public Instant getRetentionAppliesFrom() {
        return retentionAppliesFrom;
    }

    public boolean isRetentionExempt() {
        return retentionExempt;
    }

    public Instant getDeletionStartedAt() {
        return deletionStartedAt;
    }

    public int getSessionEpoch() {
        return sessionEpoch;
    }

    public Instant getDisabledAt() {
        return disabledAt;
    }

    public Instant getDeletedAt() {
        return deletedAt;
    }

    public UUID getId() {
        return id;
    }

    public String getEmail() {
        return email;
    }

    public String getDisplayName() {
        return displayName;
    }

    public String getPasswordHash() {
        return passwordHash;
    }

    public PlatformRole getRole() {
        return role;
    }

    public Instant getEmailVerifiedAt() {
        return emailVerifiedAt;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
