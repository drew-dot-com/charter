# Built by deploy/rattle/build-image.sh, which puts the toolchain (Rattle's compiler, and its library and logic
# already proved) beside these files. Rattle is x86-64 only.
FROM python:3.12.7-slim-bookworm
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin job
COPY toolchain /opt/rattle/root
COPY driver /opt/rattle/driver
WORKDIR /app
COPY run.py ./
USER job
CMD ["python3", "/app/run.py"]
