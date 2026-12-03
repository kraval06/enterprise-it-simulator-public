package io.mrta.simulator.printers;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.SparePart;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Port of printerService.ts plus hardwareService.replacePrinterSupply. */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class PrinterService {

    private final Db db;
    private final SimAuditService audit;

    public PrinterService(Db db, SimAuditService audit) {
        this.db = db;
        this.audit = audit;
    }

    public List<Printer> list() {
        return db.list("from Printer p where p.environmentId = :env order by p.name, p.id", Printer.class);
    }

    public Printer printer(String id) {
        Printer p = db.find(Printer.class, id);
        if (p == null) throw ApiException.status(404, "Printer not found");
        return p;
    }

    public Printer clearPrintQueue(String id, SimActor actor) {
        Printer p = printer(id).setQueuedJobs(0);
        audit.log(actor, "PRINTER_CLEAR_QUEUE", "Printer", id, p.getName() + " print queue cleared");
        return p;
    }

    /** Restarting the print spooler clears any stuck Error status and jams. */
    public Printer restartPrintSpooler(String id, SimActor actor) {
        Printer p = printer(id).setSpoolerRunning(true).setStatus("Online").setQueuedJobs(0);
        audit.log(actor, "PRINTER_RESTART_SPOOLER", "Printer", id, p.getName() + " spooler restarted — queue cleared, status Online");
        return p;
    }

    public Printer setPrinterStatus(String id, String status, SimActor actor) {
        Printer p = printer(id).setStatus(status);
        audit.log(actor, "PRINTER_STATUS_CHANGE", "Printer", id, p.getName() + " set to " + status);
        return p;
    }

    /** Reinstalling the driver clears a corrupted-driver-induced Error state. */
    public Printer reinstallPrinterDriver(String id, SimActor actor) {
        Printer p = printer(id).setStatus("Online").setSpoolerRunning(true);
        audit.log(actor, "PRINTER_REINSTALL_DRIVER", "Printer", id, p.getName() + " driver (" + p.getDriverName() + ") reinstalled");
        return p;
    }

    /** Installs a toner cartridge or fuser kit from stock (legacy errors are 400s). */
    public String replacePrinterSupply(String id, String supply, SimActor actor) {
        Printer printer = printer(id);
        boolean toner = supply.equals("toner");
        String expected = toner ? "Low Toner" : "Needs Maintenance";
        String kind = toner ? "PRINTER_TONER" : "PRINTER_FUSER";
        String what = toner ? "toner" : "fuser kit";
        SparePart part = db.list("from SparePart s where s.environmentId = :env and s.kind = :k and s.compatibleModels = :m order by s.id", SparePart.class, "k", kind, "m",
                printer.getModel()).stream().filter(s -> s.getQuantity() - s.getReserved() > 0).findFirst().orElse(null);
        if (part == null) throw ApiException.status(400, "No " + what + " for a " + printer.getModel() + " is in stock. Order one from Parts.");
        if (!expected.equals(printer.getConsumablesStatus())) {
            audit.log(actor, "PRINTER_SUPPLY", "Printer", id, printer.getName() + ": " + supply + " not needed (status " + printer.getConsumablesStatus() + ")", false, null);
            throw ApiException.status(400, printer.getName() + " reports " + printer.getConsumablesStatus() + ", so a new " + what + " wouldn't help.");
        }
        int before = part.getQuantity();
        printer.setConsumablesStatus("OK");
        part.setQuantity(before - 1);
        audit.log(actor, "PRINTER_SUPPLY", "Printer", id, printer.getName() + ": " + part.getPartNumber() + " installed");
        return part.getDescription() + " installed in " + printer.getName() + ". " + (before - 1) + " left in stock.";
    }
}
