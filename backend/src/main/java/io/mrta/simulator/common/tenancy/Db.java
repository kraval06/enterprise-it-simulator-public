package io.mrta.simulator.common.tenancy;

import io.mrta.simulator.common.api.ApiException;
import jakarta.persistence.EntityManager;
import jakarta.persistence.TypedQuery;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.stereotype.Component;

/**
 * Environment-scoped JPQL helper. Every query gets {@code :env} bound to the current environment
 * (RLS enforces it too); further parameters are name/value pairs:
 * {@code db.list("select d from Device d where d.environmentId = :env and d.retired = :r", Device.class, "r", false)}.
 */
@Component
public class Db {

    private final EntityManager em;

    public Db(EntityManager em) {
        this.em = em;
    }

    public EntityManager em() {
        return em;
    }

    public static UUID env() {
        return EnvironmentContext.require();
    }

    private <T> TypedQuery<T> q(String jpql, Class<T> type, Object... params) {
        TypedQuery<T> q = em.createQuery(jpql, type);
        if (jpql.contains(":env")) {
            q.setParameter("env", env());
        }
        for (int i = 0; i < params.length; i += 2) {
            q.setParameter((String) params[i], params[i + 1]);
        }
        return q;
    }

    public <T> List<T> list(String jpql, Class<T> type, Object... params) {
        return q(jpql, type, params).getResultList();
    }

    public <T> List<T> top(int limit, String jpql, Class<T> type, Object... params) {
        return q(jpql, type, params).setMaxResults(limit).getResultList();
    }

    public <T> Optional<T> first(String jpql, Class<T> type, Object... params) {
        return q(jpql, type, params).setMaxResults(1).getResultList().stream().findFirst();
    }

    public long count(String jpql, Object... params) {
        return q(jpql, Long.class, params).getSingleResult();
    }

    public int update(String jpql, Object... params) {
        var q = em.createQuery(jpql);
        if (jpql.contains(":env")) {
            q.setParameter("env", env());
        }
        for (int i = 0; i < params.length; i += 2) {
            q.setParameter((String) params[i], params[i + 1]);
        }
        return q.executeUpdate();
    }

    /** By id in the current environment, or null. */
    public <T> T find(Class<T> type, String id) {
        return id == null ? null : em.find(type, new EnvKey(env(), id));
    }

    /** By id, or a 404 "&lt;what&gt; not found". */
    public <T> T require(Class<T> type, String id, String what) {
        T t = find(type, id);
        if (t == null) {
            throw ApiException.notFound(what);
        }
        return t;
    }

    public <T> T persist(T entity) {
        em.persist(entity);
        return entity;
    }

    public void remove(Object entity) {
        em.remove(entity);
    }

    public void flush() {
        em.flush();
    }
}
