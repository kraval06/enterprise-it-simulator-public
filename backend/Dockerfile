# syntax=docker/dockerfile:1
# Multi-stage, multi-arch (linux/amd64 + linux/arm64 for OCI Ampere A1) Spring Boot image.
# Build:  docker buildx build --platform linux/arm64,linux/amd64 -t mrta-backend ./backend

FROM eclipse-temurin:21-jdk AS build
WORKDIR /src
COPY .mvn/ .mvn/
COPY mvnw pom.xml ./
RUN --mount=type=cache,target=/root/.m2 ./mvnw -q -B dependency:go-offline
COPY src/ src/
RUN --mount=type=cache,target=/root/.m2 ./mvnw -q -B -DskipTests package \
 && java -Djarmode=tools -jar target/simulator-backend-*.jar extract --layers --launcher --destination /extracted

FROM eclipse-temurin:21-jre
# Unprivileged user; nothing in the image is writable by it except /data (snapshots).
RUN groupadd --system --gid 10001 mrta \
 && useradd --system --uid 10001 --gid mrta --home-dir /app --shell /usr/sbin/nologin mrta \
 && mkdir -p /data/snapshots && chown -R mrta:mrta /data
WORKDIR /app
# Least-frequently-changing layers first, so code changes rebuild only the last layer.
COPY --from=build /extracted/dependencies/ ./
COPY --from=build /extracted/spring-boot-loader/ ./
COPY --from=build /extracted/snapshot-dependencies/ ./
COPY --from=build /extracted/application/ ./
USER mrta
EXPOSE 8080 8081
# Heap scales with the container memory limit; crash fast (and get restarted) on OOM.
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=50 -XX:+ExitOnOutOfMemoryError -XX:+UseSerialGC -Xss512k"
ENTRYPOINT ["java", "org.springframework.boot.loader.launch.JarLauncher"]
