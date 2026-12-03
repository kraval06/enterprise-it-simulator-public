package io.mrta.simulator.common.tenancy;

import java.util.function.Supplier;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Runs one step in its own transaction with the same outcome as calling the service directly from a controller.
 *
 * <p>A plain {@link TransactionTemplate} rolls back on any exception, which overrides a service's own choice: e.g.
 * {@code @Transactional(noRollbackFor = ApiException.class)} services commit the failure's audit record and partial
 * results (as the legacy code, which wasn't transactional, kept them) before the error reaches the caller. Here the
 * participating service decides: if it marked the transaction rollback-only it rolls back, otherwise what it wrote is
 * committed; either way the exception is then rethrown.
 */
public final class ServiceCall {

    private final TransactionTemplate tx;

    public ServiceCall(PlatformTransactionManager txm) {
        this.tx = new TransactionTemplate(txm);
    }

    public <T> T call(Supplier<T> work) {
        RuntimeException[] failure = new RuntimeException[1];
        T result = tx.execute(s -> {
            try {
                return work.get();
            } catch (RuntimeException e) {
                failure[0] = e;
                // A participant that wanted a rollback already marked the transaction; make that local so the
                // template rolls back quietly instead of throwing UnexpectedRollbackException.
                if (s.isRollbackOnly()) s.setRollbackOnly();
                return null;
            }
        });
        if (failure[0] != null) throw failure[0];
        return result;
    }

    public void run(Runnable work) {
        call(() -> {
            work.run();
            return null;
        });
    }
}
