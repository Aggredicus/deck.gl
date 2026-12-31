FROM node:24-alpine AS viewer
WORKDIR /viewer
# Match modules/main/package.json. Only the standalone bundle ships to the browser.
RUN npm pack --ignore-scripts deck.gl@10.0.0-rc.3 \
 && echo "762803033a5628dbee2e67682c4cca3730108507f7784728f4bcb55ffa211fa3  deck.gl-10.0.0-rc.3.tgz" | sha256sum -c - \
 && tar xzf deck.gl-10.0.0-rc.3.tgz package/dist.min.js

FROM python:3.12-slim AS extras
RUN pip install --no-deps --only-binary=:all: --target /extras laspy==2.7.0 lazrs==0.9.0

FROM opendronemap/odm:3.6.2
COPY --from=extras /extras/ /atlas/
WORKDIR /code
ENV ATLAS_BIND=0.0.0.0 OPENBLAS_NUM_THREADS=1
COPY media.py review.py alignment.py engine.py server.py test_atlas.py /atlas/
COPY static/ /atlas/static/
COPY --from=viewer /viewer/package/dist.min.js /atlas/static/deck.min.js
RUN python3 /atlas/test_atlas.py && python3 /code/run.py --help > /dev/null
ENTRYPOINT ["python3", "/atlas/server.py"]
