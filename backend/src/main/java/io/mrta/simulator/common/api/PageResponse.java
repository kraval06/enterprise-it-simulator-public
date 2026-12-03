package io.mrta.simulator.common.api;

import java.util.List;
import java.util.function.Function;
import org.springframework.data.domain.Page;

/** The one pagination envelope every list endpoint returns. Pages are zero-based. */
public record PageResponse<T>(List<T> items, int page, int size, long totalItems, int totalPages) {

    public static <E, T> PageResponse<T> of(Page<E> page, Function<E, T> mapper) {
        return new PageResponse<>(page.getContent().stream().map(mapper).toList(), page.getNumber(), page.getSize(),
                page.getTotalElements(), page.getTotalPages());
    }
}
