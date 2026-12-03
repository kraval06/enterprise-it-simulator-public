package io.mrta.simulator.simidentity;

/**
 * Where the simulated sign-in is remembered: the platform HTTP session, adapted by the web
 * layer. Keeps {@link SimSessionService} free of the servlet API (ArchitectureTest).
 */
public interface SessionAttributes {

    Object get(String key);

    void put(String key, Object value);

    void remove(String key);
}
