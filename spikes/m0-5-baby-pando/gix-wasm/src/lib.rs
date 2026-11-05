use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

use gix_pack::{cache, data, index};

static mut OUT: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len));
}

#[no_mangle]
pub extern "C" fn out_len() -> usize {
    unsafe { (*std::ptr::addr_of!(OUT)).len() }
}

#[no_mangle]
pub extern "C" fn out_ptr() -> *const u8 {
    unsafe { (*std::ptr::addr_of!(OUT)).as_ptr() }
}

fn resolve_range(r: data::EntryRange, d: &Vec<u8>) -> Option<&[u8]> {
    d.get(r.start as usize..r.end as usize)
}

fn run(pack: Vec<u8>, decode: bool) -> Result<String, String> {
    let kind = gix_hash::Kind::Sha1;
    let mut iter = data::input::BytesToEntriesIter::new_from_header(
        std::io::BufReader::new(std::io::Cursor::new(&pack[..])),
        data::input::Mode::Verify,
        data::input::EntryDataMode::Crc32,
        kind,
    )
    .map_err(|e| format!("header: {e}"))?;
    let mut idx_bytes = Vec::new();
    let outcome = index::write_data_iter_to_stream(
        index::Version::V2,
        || Ok((resolve_range, pack.clone())),
        &mut iter,
        Some(1),
        &mut gix_features::progress::Discard,
        &mut idx_bytes,
        &AtomicBool::new(false),
        kind,
        None,
        data::Version::V2,
    )
    .map_err(|e| format!("index: {e}"))?;
    let idx = index::File::from_data(idx_bytes, PathBuf::from("p.idx"), kind).map_err(|e| format!("idx: {e}"))?;
    let file = data::File::from_data(pack, PathBuf::from("p.pack"), kind).map_err(|e| format!("pack: {e}"))?;
    let mut inflate = gix_zlib::Inflate::default();
    let mut buf = Vec::new();
    let mut s = String::new();
    writeln!(s, "PACK {} {}", outcome.data_hash, outcome.num_objects).ok();
    let resolve = |id: &gix_hash::oid, _: &mut Vec<u8>| -> Result<Option<data::decode::entry::ResolvedBase>, _> {
        Ok(idx
            .lookup(id)
            .and_then(|i| file.entry(idx.pack_offset_at_index(i)).ok())
            .map(data::decode::entry::ResolvedBase::InPack))
    };
    if !decode {
        for e in idx.iter() {
            writeln!(s, "{} ? {}", e.oid, e.pack_offset).ok();
        }
        return Ok(s);
    }
    let mut lru = cache::lru::StaticLinkedList::<64>::new(32 << 20);
    for e in idx.iter() {
        let entry = file.entry(e.pack_offset).map_err(|e| format!("entry: {e}"))?;
        let o = file
            .decode_entry(entry, &mut buf, &mut inflate, &resolve, &mut lru)
            .map_err(|e| format!("decode: {e}"))?;
        write!(s, "{} {} {}", e.oid, o.kind, e.pack_offset).ok();
        if o.kind == gix_object::Kind::Commit {
            for p in gix_object::CommitRefIter::from_bytes(&buf, kind).parent_ids() {
                write!(s, " {p}").ok();
            }
        }
        s.push('\n');
    }
    Ok(s)
}

#[no_mangle]
pub unsafe extern "C" fn index_pack(ptr: *mut u8, len: usize, decode: i32) -> i32 {
    let pack = Vec::from_raw_parts(ptr, len, len);
    let (code, text) = match run(pack, decode != 0) {
        Ok(s) => (0, s),
        Err(e) => (1, e),
    };
    *std::ptr::addr_of_mut!(OUT) = text.into_bytes();
    code
}
