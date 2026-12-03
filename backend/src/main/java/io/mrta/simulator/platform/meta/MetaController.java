package io.mrta.simulator.platform.meta;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Public, unauthenticated: lets the frontend confirm it is talking to the Spring backend. */
@RestController
@RequestMapping("/api/v1/meta")
class MetaController {

    private final MetaService metaService;

    MetaController(MetaService metaService) {
        this.metaService = metaService;
    }

    @GetMapping
    MetaService.Meta meta() {
        return metaService.meta();
    }
}
