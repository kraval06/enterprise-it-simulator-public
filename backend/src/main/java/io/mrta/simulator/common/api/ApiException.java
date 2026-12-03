package io.mrta.simulator.common.api;

import org.springframework.http.HttpStatus;

/**
 * A failure the client is allowed to see. Carries an HTTP status, a stable machine-readable
 * {@code code} and a human message. Anything else that escapes a controller is reported
 * as a generic 500 without internals.
 */
public class ApiException extends RuntimeException {

    private final HttpStatus status;
    private final String code;
    /** Extra legacy error fields (e.g. winCode, detail), included in the response body. */
    private final java.util.Map<String, Object> extras = new java.util.LinkedHashMap<>();

    public ApiException(HttpStatus status, String code, String message) {
        super(message);
        this.status = status;
        this.code = code;
    }

    public ApiException with(String key, Object value) {
        if (value != null) {
            extras.put(key, value);
        }
        return this;
    }

    public java.util.Map<String, Object> extras() {
        return extras;
    }

    public static ApiException status(int status, String message) {
        return new ApiException(HttpStatus.valueOf(status), "error", message);
    }

    public static ApiException notFound(String what) {
        // Same answer whether the record doesn't exist or belongs to another environment,
        // so guessed IDs reveal nothing.
        return new ApiException(HttpStatus.NOT_FOUND, "not_found", what + " not found");
    }

    public static ApiException conflict(String code, String message) {
        return new ApiException(HttpStatus.CONFLICT, code, message);
    }

    public static ApiException badRequest(String code, String message) {
        return new ApiException(HttpStatus.BAD_REQUEST, code, message);
    }

    public static ApiException forbidden(String message) {
        return new ApiException(HttpStatus.FORBIDDEN, "forbidden", message);
    }

    public HttpStatus status() {
        return status;
    }

    public String code() {
        return code;
    }
}
