package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.api.ApiException;
import java.util.ArrayList;
import java.util.List;

/** Port of src/lib/passwordPolicy.ts: the simulated organization's password rules (new passwords only). */
public final class SimPasswordPolicy {

    public static final int MIN_LENGTH = 8;

    private SimPasswordPolicy() {
    }

    /** Same wording as passwordPolicyError(); null when the password complies. */
    public static String error(String p) {
        List<String> missing = new ArrayList<>();
        if (p == null) {
            p = "";
        }
        if (p.codePointCount(0, p.length()) < MIN_LENGTH) missing.add("at least " + MIN_LENGTH + " characters");
        if (!p.matches("(?s).*[A-Z].*")) missing.add("one uppercase letter");
        if (!p.matches("(?s).*[a-z].*")) missing.add("one lowercase letter");
        if (!p.matches("(?s).*\\d.*")) missing.add("one number");
        if (!p.matches("(?s).*[^A-Za-z0-9\\s].*")) missing.add("one special character");
        return missing.isEmpty() ? null : "The password doesn't meet the requirements: " + String.join(", ", missing) + ".";
    }

    public static void require(String p) {
        String e = error(p);
        if (e != null) {
            throw ApiException.badRequest("password_policy", e);
        }
    }
}
