package io.mrta.simulator.common.tenancy;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import java.time.Duration;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import org.springframework.orm.jpa.EntityManagerHolder;
import org.springframework.orm.jpa.JpaTransactionManager;
import org.springframework.transaction.CannotCreateTransactionException;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * A {@link JpaTransactionManager} that tells Postgres which environment each transaction
 * belongs to. Right after a transaction begins it runs
 * {@code set_config('app.environment_id', <id or ''>, true)}. The third argument makes
 * the setting transaction-local, so a pooled connection can't carry it into someone
 * else's transaction.
 *
 * <p>Row-level security policies compare against {@code app_current_environment()}.
 * With no environment in scope the value is empty, which matches no rows (fail closed).
 *
 * <p><b>Pool bulkhead.</b> Some records must survive their request failing (audit of a refused sign-in, a denied
 * action, a failed share access), so they are written in a nested {@code REQUIRES_NEW} transaction: a second
 * connection while the first is still held. With virtual threads, request concurrency is unbounded; if every pooled
 * connection were held by an outer transaction waiting for its nested one, nothing could proceed until the pool's
 * timeout (seen with 12 simultaneous registrations on a pool of 10). So at most {@code outerPermits} outermost
 * transactions run at once (pool size minus a reserve); nested ones never wait for a permit, and always find a
 * connection in the reserve.
 */
public class EnvironmentAwareTransactionManager extends JpaTransactionManager {

    private static final ThreadLocal<int[]> DEPTH = ThreadLocal.withInitial(() -> new int[1]);

    private final Semaphore outer;
    private final Duration permitTimeout;

    public EnvironmentAwareTransactionManager(EntityManagerFactory emf, int outerPermits, Duration permitTimeout) {
        super(emf);
        if (outerPermits < 1) throw new IllegalArgumentException("outerPermits must be at least 1");
        this.outer = new Semaphore(outerPermits, true);
        this.permitTimeout = permitTimeout;
    }

    /** Outermost transactions running now (for tests and diagnostics). */
    public int outerTransactionsAvailable() {
        return outer.availablePermits();
    }

    @Override
    protected void doBegin(Object transaction, TransactionDefinition definition) {
        int[] depth = DEPTH.get();
        boolean outermost = depth[0] == 0;
        if (outermost) {
            boolean acquired;
            try {
                acquired = outer.tryAcquire(permitTimeout.toMillis(), TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new CannotCreateTransactionException("Interrupted while waiting for a database transaction", e);
            }
            if (!acquired) throw new CannotCreateTransactionException("The database is busy: no transaction slot within " + permitTimeout);
        }
        depth[0]++;
        try {
            super.doBegin(transaction, definition);
            EntityManagerHolder holder = (EntityManagerHolder) TransactionSynchronizationManager.getResource(obtainEntityManagerFactory());
            if (holder == null) {
                return;
            }
            EntityManager em = holder.getEntityManager();
            String value = EnvironmentContext.current().map(Object::toString).orElse("");
            em.createNativeQuery("SELECT set_config('app.environment_id', ?1, true)")
                    .setParameter(1, value)
                    .getSingleResult();
        } catch (RuntimeException | Error e) {
            // doCleanupAfterCompletion won't run for a transaction that never began: give the slot back here.
            leave(depth);
            throw e;
        }
    }

    @Override
    protected void doCleanupAfterCompletion(Object transaction) {
        try {
            super.doCleanupAfterCompletion(transaction);
        } finally {
            leave(DEPTH.get());
        }
    }

    private void leave(int[] depth) {
        depth[0]--;
        if (depth[0] == 0) {
            outer.release();
            DEPTH.remove();
        } else if (depth[0] < 0) {
            depth[0] = 0;
        }
    }
}
