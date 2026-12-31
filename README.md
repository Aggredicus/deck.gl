# Field Atlas

**[Try the sample map](https://aggredicus.github.io/deck.gl/)** · **[Download the local app](https://aggredicus.github.io/deck.gl/Field-Atlas.zip)** · [Setup and troubleshooting](photogrammetry/README.md)

Stitch overlapping drone photos into an overhead image for garden and property design. The demo shows a finished survey. Process your own photos locally with OpenDroneMap.

1. **Start.** Extract the ZIP, start Docker Desktop and open `photogrammetry/Start-Field-Atlas.cmd` on Windows. Allow internet access for the first build. [Linux and macOS](photogrammetry/README.md#start-on-windows)
2. **Import.** Drop a folder of overlapping JPEGs or videos into the local app. Include matching DJI SRT files if available. Keep at least five unique frames.
3. **Stitch.** Choose **Orthophoto** for detailed mapping or **Quick preview** to check coverage. Review alignment, seams and holes before downloading.

**GPS is optional.** With usable positions, download a GeoTIFF for GIS. Without them, download a stitched TIFF or PNG with unknown scale and location. Check independent landmarks and distances before measuring.

## Future development

Prioritize reliable stitching, manual placement with control points, and gap detection. Keep the original images and earlier builds intact. Follow the [development guide](photogrammetry/PLAN.md) and [checkpoint process](photogrammetry/AGENTS.md). Test with the same flight both with and without GPS.

[Original deck.gl project](DECK-GL.md) · [MIT license](LICENSE) · [OpenDroneMap](https://github.com/OpenDroneMap/ODM) · [Brighton Beach sample © Piero Toffanin](photogrammetry/demo/DATA-LICENSE.txt)
