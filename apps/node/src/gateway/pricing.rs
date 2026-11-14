//! `pricing.json`: integer nano-USD per million tokens, tiers with time windows first and the
//! windowless tier last (M2 §1.6). Cost is `(Σ tokens × price + 500_000) / 1_000_000`, rounded
//! half up once per call, never per component.

use alethio_protocol::{Cost, PriceTier, TokenCounts};
use serde_json::Value;
use time::OffsetDateTime;

#[derive(Clone, Debug)]
pub struct Window {
    pub weekdays_only: bool,
    pub from_min: u32,
    pub to_min: u32,
}

#[derive(Clone, Debug)]
pub struct Tier {
    pub tier: PriceTier,
    pub windows: Vec<Window>,
    pub input_cache_hit: u64,
    pub input_cache_miss: u64,
    pub input_cache_write: u64,
    pub output: u64,
}

#[derive(Clone, Debug)]
pub struct PriceEntry {
    pub price_id: String,
    pub source: String,
    pub as_of: String,
    pub tiers: Vec<Tier>,
}

#[derive(Clone, Debug, Default)]
pub struct PriceTable {
    pub entries: Vec<PriceEntry>,
}

fn int(v: &Value, what: &str) -> Result<u64, String> {
    v.as_u64().ok_or_else(|| format!("{what}: price must be an integer in nano-USD per Mtok, got {v}"))
}

fn minutes(s: &str) -> Result<u32, String> {
    let (h, m) = s.split_once(':').ok_or_else(|| format!("bad time {s:?}"))?;
    let (h, m): (u32, u32) = (h.parse().map_err(|_| format!("bad time {s:?}"))?, m.parse().map_err(|_| format!("bad time {s:?}"))?);
    if h > 24 || m > 59 { Err(format!("bad time {s:?}")) } else { Ok(h * 60 + m) }
}

impl PriceTable {
    pub fn load(text: &str) -> Result<Self, String> {
        let v: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        if v["unit"] != "nanousd_per_mtok" {
            return Err("pricing unit must be nanousd_per_mtok".into());
        }
        let mut entries = Vec::new();
        for p in v["prices"].as_array().ok_or("prices must be an array")? {
            let price_id = p["price_id"].as_str().ok_or("price_id")?.to_string();
            let mut tiers = Vec::new();
            for t in p["tiers"].as_array().ok_or("tiers must be an array")? {
                let tier: PriceTier = serde_json::from_value(t["tier"].clone()).map_err(|e| format!("{price_id}: tier {e}"))?;
                let windows = t["windows_utc"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|w| {
                        let weekdays_only = match w["weekdays"].as_str() {
                            Some("mon-fri") => true,
                            Some("all") => false,
                            other => return Err(format!("{price_id}: weekdays {other:?}")),
                        };
                        Ok(Window { weekdays_only, from_min: minutes(w["from"].as_str().unwrap_or(""))?, to_min: minutes(w["to"].as_str().unwrap_or(""))? })
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                tiers.push(Tier {
                    tier,
                    windows,
                    input_cache_hit: int(&t["input_cache_hit"], &price_id)?,
                    input_cache_miss: int(&t["input_cache_miss"], &price_id)?,
                    input_cache_write: int(&t["input_cache_write"], &price_id)?,
                    output: int(&t["output"], &price_id)?,
                });
            }
            if tiers.last().is_none_or(|t| !t.windows.is_empty()) {
                return Err(format!("{price_id}: the last tier must have no windows"));
            }
            entries.push(PriceEntry { price_id, source: p["source"].as_str().unwrap_or("").into(), as_of: p["as_of"].as_str().unwrap_or("").into(), tiers });
        }
        Ok(Self { entries })
    }

    pub fn bundled() -> Self {
        Self::load(include_str!("../../data/pricing.json")).expect("bundled pricing.json loads")
    }

    pub fn entry(&self, price_id: &str) -> Option<&PriceEntry> {
        self.entries.iter().find(|e| e.price_id == price_id)
    }

    pub fn cost(&self, price_id: &str, tokens: &TokenCounts, started_at: OffsetDateTime) -> Option<Cost> {
        let entry = self.entry(price_id)?;
        let tier = tier_at(entry, started_at);
        Some(Cost { nanousd: nanousd(tokens, tier), price_id: price_id.into(), tier: tier.tier })
    }

    pub fn upper_bound(&self, price_id: &str, input: u64, output: u64) -> Option<u64> {
        let entry = self.entry(price_id)?;
        entry.tiers.iter().map(|tier| {
            let input_price = tier.input_cache_hit.max(tier.input_cache_miss).max(tier.input_cache_write);
            let sum = input as u128 * input_price as u128 + output as u128 * tier.output as u128;
            u64::try_from(sum.div_ceil(1_000_000)).unwrap_or(u64::MAX)
        }).max()
    }
}

/// The first tier with a window holding `t`, else the windowless tier.
pub fn tier_at(entry: &PriceEntry, t: OffsetDateTime) -> &Tier {
    let t = t.to_offset(time::UtcOffset::UTC);
    let weekday = t.weekday().number_from_monday() <= 5;
    let minute = t.hour() as u32 * 60 + t.minute() as u32;
    entry
        .tiers
        .iter()
        .find(|tier| tier.windows.iter().any(|w| (!w.weekdays_only || weekday) && minute >= w.from_min && minute < w.to_min))
        .or_else(|| entry.tiers.iter().find(|tier| tier.windows.is_empty()))
        .expect("load checked the windowless tier")
}

pub fn nanousd(t: &TokenCounts, tier: &Tier) -> u64 {
    let sum = t.input_cache_hit as u128 * tier.input_cache_hit as u128
        + t.input_cache_miss as u128 * tier.input_cache_miss as u128
        + t.input_cache_write as u128 * tier.input_cache_write as u128
        + t.output as u128 * tier.output as u128;
    ((sum + 500_000) / 1_000_000) as u64
}
