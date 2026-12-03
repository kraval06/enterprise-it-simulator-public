package io.mrta.simulator.shares;

import java.util.Map;

/** Port of fileServerService.FsError: what Windows would show, with the real cause in {@link #detail()}. */
public class FsError extends RuntimeException {

    public static final Map<String, Integer> WIN_CODE = Map.of("PATH_NOT_FOUND", 53, "NAME_NOT_FOUND", 67, "ACCESS_DENIED", 5, "DISK_FULL", 112,
            "FILE_NOT_FOUND", 2, "ALREADY_EXISTS", 183, "INVALID_NAME", 123, "BAD_PATH", 161);
    public static final String PATH_NOT_FOUND = "The network path was not found.";
    public static final String NAME_NOT_FOUND = "The network name cannot be found.";
    public static final String ACCESS_DENIED = "Access is denied.";
    public static final String DISK_FULL = "There is not enough space on the disk.";

    private final String code;
    private final String detail;

    public FsError(String code, String message, String detail) {
        super(message);
        this.code = code;
        this.detail = detail;
    }

    public FsError(String code, String message) {
        this(code, message, null);
    }

    public String code() {
        return code;
    }

    public int winCode() {
        return WIN_CODE.get(code);
    }

    public String detail() {
        return detail;
    }
}
