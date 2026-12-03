package io.mrta.simulator;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;

import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;
import org.springframework.data.repository.Repository;
import org.springframework.web.bind.annotation.RestController;

/** Layering rules for the modular monolith (docs/migration/01-PHASE0-AUDIT.md, D8). */
@AnalyzeClasses(packages = "io.mrta.simulator", importOptions = ImportOption.DoNotIncludeTests.class)
class ArchitectureTest {

    /** Controllers translate HTTP to service calls; data access goes through services. */
    @ArchTest
    static final ArchRule controllersDoNotUseRepositories = noClasses()
            .that().areAnnotatedWith(RestController.class)
            .should().dependOnClassesThat().areAssignableTo(Repository.class)
            .allowEmptyShould(true);

    /**
     * Environment rows are only visible inside a transaction (RLS reads the environment set at
     * transaction start), so controllers must not query directly: they'd see nothing.
     */
    @ArchTest
    static final ArchRule controllersDoNotQuery = noClasses()
            .that().areAnnotatedWith(RestController.class)
            .should().dependOnClassesThat().areAssignableTo(io.mrta.simulator.common.tenancy.Db.class)
            .orShould().dependOnClassesThat().areAssignableTo(jakarta.persistence.EntityManager.class)
            .allowEmptyShould(true);

    /** Shared infrastructure must not depend on feature modules. */
    @ArchTest
    static final ArchRule commonIsIndependent = noClasses()
            .that().resideInAPackage("..simulator.common..")
            .should().dependOnClassesThat().resideInAnyPackage(
                    "..simulator.platform..", "..simulator.environments..", "..simulator.knowledge..",
                    "..simulator.servicedesk..", "..simulator.snapshots..")
            .allowEmptyShould(true);

    /** Business logic never reaches for the servlet API. */
    @ArchTest
    static final ArchRule servicesAreHttpFree = noClasses()
            .that().haveSimpleNameEndingWith("Service")
            .should().dependOnClassesThat().resideInAnyPackage("jakarta.servlet..")
            .allowEmptyShould(true);
}
