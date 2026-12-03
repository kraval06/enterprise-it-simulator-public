package io.mrta.simulator.shares;

/** Port of driveMapService.DriveError (net use failures with their Windows code). */
public class DriveError extends RuntimeException {

    private final int winCode;
    private final String detail;

    public DriveError(String message, int winCode, String detail) {
        super(message);
        this.winCode = winCode;
        this.detail = detail;
    }

    public DriveError(String message, int winCode) {
        this(message, winCode, null);
    }

    public int winCode() {
        return winCode;
    }

    public String detail() {
        return detail;
    }
}
