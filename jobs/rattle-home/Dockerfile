# A home with Rattle's toolchain in it: charter-home, plus what charter-job-rattle proves crates with.
# Build both of those first (deploy/rattle/build-image.sh makes the second), then:
#   docker build -t charter-rattle-home jobs/rattle-home
# Everything is under /opt, which stays in the image and is read-only in the box: a root home copies only /usr, /etc and
# /var to its disk, so the toolchain takes none of the renter's disk and a rebuilt image brings a newer one.
ARG BASE=charter-home
ARG TOOLCHAIN=charter-job-rattle
FROM ${TOOLCHAIN} AS toolchain
FROM ${BASE}
USER root
COPY --from=toolchain /opt/rattle /opt/rattle
COPY rattle-crate README.md /opt/rattle/
COPY example /opt/rattle/example
RUN chmod 755 /opt/rattle/rattle-crate && chmod -R a+rX /opt/rattle/example /opt/rattle/README.md \
  && ln -s /opt/rattle/rattle-crate /usr/local/bin/rattle-crate
USER tenant
