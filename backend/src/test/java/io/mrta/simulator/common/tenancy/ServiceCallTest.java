package io.mrta.simulator.common.tenancy;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.AbstractPlatformTransactionManager;
import org.springframework.transaction.support.DefaultTransactionStatus;
import org.springframework.transaction.support.SmartTransactionObject;
import org.springframework.transaction.support.TransactionTemplate;

/** ServiceCall gives the same outcome as calling the service directly: the participant decides commit vs rollback. */
class ServiceCallTest {

    /** A transaction manager that only records what happened. */
    static final class Recording extends AbstractPlatformTransactionManager {
        final List<String> log = new ArrayList<>();
        private Tx current;

        static final class Tx implements SmartTransactionObject {
            boolean active;
            boolean rollbackOnly;

            @Override
            public boolean isRollbackOnly() {
                return rollbackOnly;
            }

            @Override
            public void flush() {
            }
        }

        @Override
        protected Object doGetTransaction() {
            return current != null ? current : new Tx();
        }

        @Override
        protected boolean isExistingTransaction(Object transaction) {
            return ((Tx) transaction).active;
        }

        @Override
        protected void doBegin(Object transaction, TransactionDefinition definition) {
            Tx t = (Tx) transaction;
            t.active = true;
            current = t;
        }

        @Override
        protected void doCommit(DefaultTransactionStatus status) {
            log.add("commit");
        }

        @Override
        protected void doRollback(DefaultTransactionStatus status) {
            log.add("rollback");
        }

        @Override
        protected void doSetRollbackOnly(DefaultTransactionStatus status) {
            ((Tx) status.getTransaction()).rollbackOnly = true;
        }

        @Override
        protected void doCleanupAfterCompletion(Object transaction) {
            current = null;
        }
    }

    @Test
    void returnsTheResultAndCommits() {
        Recording txm = new Recording();
        assertEquals("ok", new ServiceCall(txm).call(() -> "ok"));
        assertEquals(List.of("commit"), txm.log);
    }

    @Test
    void aFailureTheServiceDoesNotRollBackIsCommittedThenRethrown() {
        Recording txm = new Recording();
        RuntimeException boom = new IllegalStateException("refused, but the audit record stays");
        RuntimeException thrown = assertThrows(IllegalStateException.class, () -> new ServiceCall(txm).call(() -> {
            throw boom;
        }));
        assertSame(boom, thrown);
        assertEquals(List.of("commit"), txm.log);
    }

    @Test
    void aFailureTheServiceRollsBackIsRolledBackQuietlyThenRethrown() {
        Recording txm = new Recording();
        TransactionTemplate participant = new TransactionTemplate(txm);
        RuntimeException thrown = assertThrows(IllegalArgumentException.class, () -> new ServiceCall(txm).run(() -> participant.executeWithoutResult(s -> {
            throw new IllegalArgumentException("service wanted a rollback");
        })));
        assertEquals("service wanted a rollback", thrown.getMessage());
        assertEquals(List.of("rollback"), txm.log);
    }
}
