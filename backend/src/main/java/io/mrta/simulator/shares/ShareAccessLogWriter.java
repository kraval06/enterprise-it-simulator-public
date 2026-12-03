package io.mrta.simulator.shares;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.ShareAccessLog;
import java.time.Instant;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Share access history. Denied/failed attempts commit on their own: the operation itself rolls back. */
@Component
public class ShareAccessLogWriter {

    private final Db db;

    public ShareAccessLogWriter(Db db) {
        this.db = db;
    }

    @Transactional
    public void allowed(String shareId, String employeeId, String userName, String hostname, String path, String action) {
        write(shareId, employeeId, userName, hostname, path, action, "ALLOWED", null);
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void failed(String shareId, String employeeId, String userName, String hostname, String path, String action, String result, String detail) {
        write(shareId, employeeId, userName, hostname, path, action, result, detail);
    }

    private void write(String shareId, String employeeId, String userName, String hostname, String path, String action, String result, String detail) {
        db.persist(new ShareAccessLog(Db.env(), Ids.newId()).setShareId(shareId).setEmployeeId(employeeId).setUserName(userName).setDeviceHostname(hostname)
                .setPath(path).setAction(action).setResult(result).setDetail(detail).setAt(Instant.now()));
    }
}
