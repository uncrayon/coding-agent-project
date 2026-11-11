//! The ID token's verification (§1.7 Sign-in): the signature against the pinned JWKS, `iss`,
//! `aud`, `exp`, `nonce`, the pinned algorithm and `azp`. It yields only `sub`.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::signature::{self, RsaPublicKeyComponents};
use serde_json::Value;

pub(super) struct Expect<'a> {
    pub issuer: &'a str,
    pub client_id: &'a str,
    pub nonce: &'a str,
    /// The algorithm P0-A row L1 recorded.
    pub alg: &'a str,
    /// Row L1 saw `azp`, so it must be there. An `azp` present is checked either way.
    pub azp_required: bool,
    pub now: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Invalid;

/// The verified `sub`.
pub(super) fn verify(token: &str, jwks: &Value, e: &Expect) -> Result<String, Invalid> {
    let mut parts = token.split('.');
    let (Some(head), Some(body), Some(sig), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(Invalid);
    };
    let decode = |s: &str| URL_SAFE_NO_PAD.decode(s).map_err(|_| Invalid);
    let header: Value = serde_json::from_slice(&decode(head)?).map_err(|_| Invalid)?;
    let alg = header["alg"].as_str().ok_or(Invalid)?;
    if alg != e.alg {
        return Err(Invalid);
    }
    let params: &signature::RsaParameters = match alg {
        "RS256" => &signature::RSA_PKCS1_2048_8192_SHA256,
        "RS384" => &signature::RSA_PKCS1_2048_8192_SHA384,
        "RS512" => &signature::RSA_PKCS1_2048_8192_SHA512,
        _ => return Err(Invalid),
    };
    let signed = &token[..head.len() + 1 + body.len()];
    let sig = decode(sig)?;
    let kid = header["kid"].as_str();
    let verified = jwks["keys"].as_array().into_iter().flatten().filter(|k| {
        k["kty"] == "RSA"
            && kid.is_none_or(|kid| k["kid"] == kid)
            && k.get("alg").is_none_or(|a| a == alg)
            && k.get("use").is_none_or(|u| u == "sig")
    });
    let mut ok = false;
    for k in verified {
        let (Some(n), Some(x)) = (k["n"].as_str().and_then(|s| URL_SAFE_NO_PAD.decode(s).ok()), k["e"].as_str().and_then(|s| URL_SAFE_NO_PAD.decode(s).ok())) else {
            continue;
        };
        if (RsaPublicKeyComponents { n: &n, e: &x }).verify(params, signed.as_bytes(), &sig).is_ok() {
            ok = true;
            break;
        }
    }
    if !ok {
        return Err(Invalid);
    }
    let claims: Value = serde_json::from_slice(&decode(body)?).map_err(|_| Invalid)?;
    let aud_ok = match &claims["aud"] {
        Value::String(a) => a == e.client_id,
        Value::Array(list) => list.iter().any(|a| a == e.client_id),
        _ => false,
    };
    let azp_ok = match claims.get("azp") {
        Some(azp) => azp == e.client_id,
        None => !e.azp_required,
    };
    let exp_ok = claims["exp"].as_i64().is_some_and(|exp| exp > e.now);
    if claims["iss"] != e.issuer || !aud_ok || !azp_ok || !exp_ok || claims["nonce"] != e.nonce {
        return Err(Invalid);
    }
    claims["sub"].as_str().filter(|s| !s.is_empty()).map(String::from).ok_or(Invalid)
}
