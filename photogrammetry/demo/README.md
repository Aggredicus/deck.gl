# Field Atlas demo

[Open the demo](https://aggredicus.github.io/deck.gl/) · [Deployment history](https://github.com/Aggredicus/deck.gl/actions/workflows/field-atlas.yml)

The public viewer includes a reduced orthophoto, the 18 original camera centers and 60,000 points sampled without replacement from the Brighton Beach reconstruction. It also includes the Mini 3 spacing calculator. It has no client photo inputs or processing API.

The source photography is [Brighton Beach](https://github.com/pierotofy/drone_dataset_brighton_beach) by Piero Toffanin. See [data license](DATA-LICENSE.txt). The image is a Web Mercator preview with WGS84 bounds in `flight.json`. The map statistics describe the original full build. The editable sample comes from a separate 190,548-point reconstruction of the same 18 images resized to 1,400 pixels for testing. Each 13-byte record of `cloud.bin` stores three little-endian signed 16-bit centimeter offsets from (576705, 5188170, 162) m in the local UTM frame, then three unsigned RGB bytes, a noise score and a 24-bit little-endian mask of recorded views. Bit zero corresponds to DJI_0018.JPG. The camera sheet contains reduced source thumbnails. The point sample uses NumPy default_rng with seed 32. It is for visualization only.

## Run the Pages build locally

From the repository root, with Bash, Git, Node.js, npm, tar, sha256sum and unzip installed, run

```sh
bash photogrammetry/demo/build.sh
python3 -m http.server 8080 --bind 127.0.0.1 --directory dist/field-atlas
```

Open [localhost](http://127.0.0.1:8080). The build verifies the standalone deck.gl archive and packages the committed processing app for download. Only the static site belongs in the Pages artifact. Never put project photos or results in the demo directory.

## Deployment

The [workflow](../../.github/workflows/field-atlas.yml) builds on relevant pushes to `master` or a manual run on that branch. In repository settings select GitHub Actions as the Pages source. The deploy job uses the github-pages environment. It needs no personal access token. The original upstream website workflow is independent of this demo.
