package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.tenancy.EnvScopedEntity;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

/**
 * A sign-in account inside one simulated organization (legacy {@code Operator}). NOT a
 * platform account: its role is a simulated enterprise role and never grants platform
 * authority (D2). The password hash is never serialized.
 */
@Entity
@Table(name = "sim_operator")
public class SimOperator extends EnvScopedEntity {

    @Column(name = "username", nullable = false)
    private String username;

    @com.fasterxml.jackson.annotation.JsonIgnore
    @Column(name = "password_hash", nullable = false)
    private String passwordHash;

    @Column(name = "display_name", nullable = false)
    private String displayName;

    @Enumerated(EnumType.STRING)
    @Column(name = "role", nullable = false)
    private SimRole role;

    @Column(name = "is_system")
    private boolean system;

    @Column(name = "employee_id")
    private String employeeId;

    @Column(name = "must_change_password")
    private boolean mustChangePassword;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "staff_employee_id")
    private String staffEmployeeId;

    @Column(name = "deleted_at")
    private Instant deletedAt;

    @Column(name = "deleted_username")
    private String deletedUsername;

    @Column(name = "disabled_at")
    private Instant disabledAt;

    @Column(name = "disabled_ad_account")
    private boolean disabledAdAccount;

    @Column(name = "sessions_revoked_at")
    private Instant sessionsRevokedAt;

    /** Staff console sign-in expiry (legacy Session.expiresAt); null when signed out. */
    @Column(name = "signed_in_until")
    private Instant signedInUntil;

    protected SimOperator() {
    }

    public SimOperator(UUID environmentId, String id, String username, String passwordHash, String displayName, SimRole role) {
        super(environmentId, id);
        this.username = username;
        this.passwordHash = passwordHash;
        this.displayName = displayName;
        this.role = role;
        this.createdAt = Instant.now();
    }

    /** Legacy loginRefused() minus the staff-employee check (needs the employee: SimSessionService). */
    public boolean signInRefused() {
        return deletedAt != null || disabledAt != null || system;
    }

    public boolean isStaff() {
        return role == SimRole.ADMIN || role == SimRole.TECHNICIAN;
    }

    public String getUsername() {
        return username;
    }

    public SimOperator setUsername(String value) {
        this.username = value;
        return this;
    }

    @com.fasterxml.jackson.annotation.JsonIgnore
    public String getPasswordHash() {
        return passwordHash;
    }

    public SimOperator setPasswordHash(String value) {
        this.passwordHash = value;
        return this;
    }

    public String getDisplayName() {
        return displayName;
    }

    public SimOperator setDisplayName(String value) {
        this.displayName = value;
        return this;
    }

    public SimRole getRole() {
        return role;
    }

    public SimOperator setRole(SimRole value) {
        this.role = value;
        return this;
    }

    @com.fasterxml.jackson.annotation.JsonProperty("isSystem")
    public boolean isSystem() {
        return system;
    }

    public SimOperator setSystem(boolean value) {
        this.system = value;
        return this;
    }

    public String getEmployeeId() {
        return employeeId;
    }

    public SimOperator setEmployeeId(String value) {
        this.employeeId = value;
        return this;
    }

    public boolean isMustChangePassword() {
        return mustChangePassword;
    }

    public SimOperator setMustChangePassword(boolean value) {
        this.mustChangePassword = value;
        return this;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    public String getStaffEmployeeId() {
        return staffEmployeeId;
    }

    public SimOperator setStaffEmployeeId(String value) {
        this.staffEmployeeId = value;
        return this;
    }

    public Instant getDeletedAt() {
        return deletedAt;
    }

    public SimOperator setDeletedAt(Instant value) {
        this.deletedAt = value;
        return this;
    }

    public String getDeletedUsername() {
        return deletedUsername;
    }

    public SimOperator setDeletedUsername(String value) {
        this.deletedUsername = value;
        return this;
    }

    public Instant getDisabledAt() {
        return disabledAt;
    }

    public SimOperator setDisabledAt(Instant value) {
        this.disabledAt = value;
        return this;
    }

    public boolean isDisabledAdAccount() {
        return disabledAdAccount;
    }

    public SimOperator setDisabledAdAccount(boolean value) {
        this.disabledAdAccount = value;
        return this;
    }

    public Instant getSessionsRevokedAt() {
        return sessionsRevokedAt;
    }

    public SimOperator setSessionsRevokedAt(Instant value) {
        this.sessionsRevokedAt = value;
        this.signedInUntil = null;
        return this;
    }

    public Instant getSignedInUntil() {
        return signedInUntil;
    }

    public SimOperator setSignedInUntil(Instant value) {
        this.signedInUntil = value;
        return this;
    }
}
