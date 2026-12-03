package io.mrta.simulator.common;

/**
 * The product's own name and description, separate from the simulated organization (each trainee can rename theirs).
 * The frontend has the same values in src/lib/product.ts.
 */
public final class Product {

    public static final String NAME = "Enterprise IT Simulator";

    public static final String TAGLINE =
            "An interactive enterprise IT training platform for realistic help desk troubleshooting, systems administration, and infrastructure management.";

    private Product() {
    }
}
