//! The pairing URL as a QR code, an SVG the setup page shows as is.

use qrcode::QrCode;
use qrcode::render::svg;

pub fn svg(url: &str) -> String {
    QrCode::new(url.as_bytes())
        .map(|c| c.render::<svg::Color>().min_dimensions(240, 240).quiet_zone(true).dark_color(svg::Color("#000000")).light_color(svg::Color("#ffffff")).build())
        .unwrap_or_default()
}
