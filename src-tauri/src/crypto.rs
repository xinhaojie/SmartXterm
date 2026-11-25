// SmartXterm 加密工具后端：Base64 / MD5 / SHA256 / SHA512 / AES / RSA
// 全部纯 Rust 实现；AES 支持 GCM(带认证)与 CBC，密钥支持 PBKDF2 口令派生或原始 hex；
// RSA 支持密钥生成/导入导出(PKCS#1 PEM)、加解密(混合加密支持大文件)、签名验签。
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use rsa::pkcs1::{DecodeRsaPrivateKey, DecodeRsaPublicKey, EncodeRsaPrivateKey, EncodeRsaPublicKey};
use rsa::pkcs1v15::{Pkcs1v15Encrypt, Signature as RsaSig, SigningKey, VerifyingKey};
use rsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
use rsa::signature::{Signer, Verifier};
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde::Serialize;
use sha2::{Digest, Sha256, Sha512};
use std::fs;

const B64: base64::engine::general_purpose::GeneralPurpose =
    base64::engine::general_purpose::STANDARD;

#[derive(Serialize)]
pub struct HashResult {
    pub md5: String,
    pub sha256: String,
    pub sha512: String,
    pub size: u64,
}

fn hex_string(bytes: &[u8], upper: bool) -> String {
    let s: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    if upper { s.to_uppercase() } else { s }
}

// ---------- Base64 ----------

#[tauri::command]
pub fn crypto_b64_encode(text: String, url_safe: bool) -> Result<String, String> {
    if url_safe {
        Ok(base64::engine::general_purpose::URL_SAFE.encode(text.as_bytes()))
    } else {
        Ok(B64.encode(text.as_bytes()))
    }
}

#[tauri::command]
pub fn crypto_b64_decode(text: String, url_safe: bool) -> Result<String, String> {
    let bytes = (if url_safe {
        base64::engine::general_purpose::URL_SAFE.decode(text.trim())
    } else {
        B64.decode(text.trim())
    }).map_err(|e| format!("Base64 解码失败: {e}"))?;
    String::from_utf8(bytes).map_err(|e| format!("解码结果不是有效 UTF-8 文本: {e}"))
}

/// 文件 Base64 编码：返回 data URL 头 + base64 文本（大文件由前端分段读取，这里限制 64MB）
#[tauri::command]
pub fn crypto_b64_encode_file(path: String, url_safe: bool) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err("文件超过 64MB，Base64 工具仅处理 smaller 文件".into());
    }
    if url_safe {
        Ok(base64::engine::general_purpose::URL_SAFE.encode(&bytes))
    } else {
        Ok(B64.encode(&bytes))
    }
}

/// 文件 Base64 解码并写入目标路径
#[tauri::command]
pub fn crypto_b64_decode_file(b64: String, url_safe: bool, out_path: String) -> Result<u64, String> {
    let bytes = (if url_safe {
        base64::engine::general_purpose::URL_SAFE.decode(b64.trim())
    } else {
        B64.decode(b64.trim())
    }).map_err(|e| format!("Base64 解码失败: {e}"))?;
    fs::write(&out_path, &bytes).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(bytes.len() as u64)
}

// ---------- 摘要：MD5 / SHA256 / SHA512（字符串 + 文件） ----------

#[tauri::command]
pub fn crypto_hash_text(text: String) -> HashResult {
    let mut m = md5::Md5::new();
    m.update(text.as_bytes());
    HashResult {
        md5: hex_string(&m.finalize(), false),
        sha256: hex_string(&Sha256::digest(text.as_bytes()), false),
        sha512: hex_string(&Sha512::digest(text.as_bytes()), false),
        size: text.as_bytes().len() as u64,
    }
}

/// 文件摘要：流式读取，支持任意大小文件（不整文件读入内存）
#[tauri::command]
pub fn crypto_hash_file(path: String) -> Result<HashResult, String> {
    use std::io::Read;
    let mut f = fs::File::open(&path).map_err(|e| format!("打开文件失败: {e}"))?;
    let mut md5_h = md5::Md5::new();
    let mut s256 = Sha256::new();
    let mut s512 = Sha512::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取文件失败: {e}"))?;
        if n == 0 { break; }
        md5_h.update(&buf[..n]);
        s256.update(&buf[..n]);
        s512.update(&buf[..n]);
        total += n as u64;
    }
    Ok(HashResult {
        md5: hex_string(&md5_h.finalize(), false),
        sha256: hex_string(&s256.finalize(), false),
        sha512: hex_string(&s512.finalize(), false),
        size: total,
    })
}
// ---------- AES 对称加解密 ----------
// 容器: "SXAES1"(6) + ver(1) + mode(1:0=GCM,1=CBC) + kdf(1:0=pbkdf2,1=rawhex)
//       + salt[16] + iv[16]（GCM 取前 12 字节作 nonce）+ ciphertext（GCM 自带 tag）

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use cipher::block_padding::Pkcs7;
use cipher::generic_array::GenericArray;
use cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use pbkdf2::pbkdf2_hmac;

const AES_MAGIC: &[u8; 6] = b"SXAES1";

pub fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    let s = s.trim().replace([' ', '-', '\n', '\r'], "");
    if s.len() % 2 != 0 { return Err("十六进制长度必须为偶数".into()); }
    (0..s.len()).step_by(2).map(|i| {
        u8::from_str_radix(&s[i..i+2], 16).map_err(|_| format!("非法十六进制: {}", &s[i..i+2]))
    }).collect()
}

fn aes_key(kdf: u8, password: &str, key_hex: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    if kdf == 1 {
        let raw = hex_decode(key_hex).map_err(|e| format!("hex 密钥无效: {e}"))?;
        if raw.len() != 32 { return Err("hex 密钥必须是 64 个十六进制字符(AES-256)".into()); }
        let mut k = [0u8; 32]; k.copy_from_slice(&raw); Ok(k)
    } else {
        if password.is_empty() { return Err("密码不能为空".into()); }
        let mut k = [0u8; 32];
        pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, 100_000, &mut k);
        Ok(k)
    }
}

fn aes_encrypt_inner(data: &[u8], mode: u8, password: &str, key_hex: &str) -> Result<Vec<u8>, String> {
    let mut salt = [0u8; 16]; OsRng.fill_bytes(&mut salt);
    let kdf = if key_hex.trim().is_empty() { 0u8 } else { 1u8 };
    let key = aes_key(kdf, password, key_hex, &salt)?;
    let mut iv = [0u8; 16]; OsRng.fill_bytes(&mut iv);
    let mut out = Vec::with_capacity(data.len() + 64);
    out.extend_from_slice(AES_MAGIC);
    out.extend_from_slice(&[1, mode, kdf]);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&iv);
    if mode == 0 {
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
        let ct = cipher.encrypt(Nonce::from_slice(&iv[..12]), data)
            .map_err(|e| format!("AES-GCM 加密失败: {e}"))?;
        out.extend_from_slice(&ct);
    } else {
        let enc = cbc::Encryptor::<aes::Aes256>::new(
            GenericArray::from_slice(&key), GenericArray::from_slice(&iv));
        out.extend_from_slice(&enc.encrypt_padded_vec_mut::<Pkcs7>(data));
    }
    Ok(out)
}

fn aes_decrypt_inner(blob: &[u8], password: &str, key_hex: &str) -> Result<Vec<u8>, String> {
    if blob.len() < 41 || &blob[..6] != AES_MAGIC { return Err("不是有效的 SXAES 加密容器".into()); }
    if blob[6] != 1 { return Err("不支持的容器版本".into()); }
    let mode = blob[7]; let kdf = blob[8];
    let salt = &blob[9..25]; let iv = &blob[25..41]; let ct = &blob[41..];
    let key = aes_key(kdf, password, key_hex, salt)?;
    if mode == 0 {
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
        cipher.decrypt(Nonce::from_slice(&iv[..12]), ct)
            .map_err(|_| "AES-GCM 解密失败：密码/密钥错误或数据被篡改".into())
    } else {
        let dec = cbc::Decryptor::<aes::Aes256>::new(
            GenericArray::from_slice(&key), GenericArray::from_slice(iv));
        dec.decrypt_padded_vec_mut::<Pkcs7>(ct)
            .map_err(|_| "AES-CBC 解密失败：密码/密钥错误或数据格式错误".into())
    }
}

#[tauri::command]
pub fn crypto_aes_encrypt(text: String, mode: u8, password: String, key_hex: String) -> Result<String, String> {
    Ok(B64.encode(aes_encrypt_inner(text.as_bytes(), mode, &password, &key_hex)?))
}

#[tauri::command]
pub fn crypto_aes_decrypt(b64: String, mode: u8, password: String, key_hex: String) -> Result<String, String> {
    let _ = mode; // 解密模式由密文容器头自判，参数仅为前端对称传参保留
    let blob = B64.decode(b64.trim()).map_err(|e| format!("Base64 解码失败: {e}"))?;
    let plain = aes_decrypt_inner(&blob, &password, &key_hex)?;
    String::from_utf8(plain).map_err(|_| "解密结果不是 UTF-8 文本（二进制内容请用文件模式）".into())
}

#[tauri::command]
pub fn crypto_aes_encrypt_file(path: String, out_path: String, mode: u8, password: String, key_hex: String) -> Result<u64, String> {
    let data = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    let blob = aes_encrypt_inner(&data, mode, &password, &key_hex)?;
    let n = blob.len() as u64;
    fs::write(&out_path, blob).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(n)
}

#[tauri::command]
pub fn crypto_aes_decrypt_file(path: String, out_path: String, password: String, key_hex: String) -> Result<u64, String> {
    let blob = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    let plain = aes_decrypt_inner(&blob, &password, &key_hex)?;
    let n = plain.len() as u64;
    fs::write(&out_path, plain).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(n)
}
// ---------- RSA：密钥管理 / 加解密（混合）/ 签名验签 ----------

#[derive(Serialize)]
pub struct RsaKeys { pub private_pem: String, pub public_pem: String }

#[tauri::command]
pub fn crypto_rsa_keygen(bits: usize) -> Result<RsaKeys, String> {
    if !(1024..=4096).contains(&bits) || bits % 128 != 0 { return Err("密钥长度需为 1024~4096 且是 128 的倍数".into()); }
    let key = RsaPrivateKey::new(&mut OsRng, bits).map_err(|e| format!("生成密钥失败: {e}"))?;
    use rsa::pkcs1::LineEnding;
    let private_pem = key.to_pkcs1_pem(LineEnding::LF).map_err(|e| e.to_string())?.to_string();
    let public_pem = RsaPublicKey::from(&key)
        .to_pkcs1_pem(LineEnding::LF).map_err(|e| e.to_string())?.to_string();
    Ok(RsaKeys { private_pem, public_pem })
}

fn load_pub(pem: &str) -> Result<RsaPublicKey, String> {
    RsaPublicKey::from_pkcs1_pem(pem.trim())
        .or_else(|_| rsa::pkcs8::DecodePublicKey::from_public_key_pem(pem.trim()))
        .map_err(|e| format!("读取公钥失败(支持 PKCS#1/PKCS#8 PEM): {e}"))
}
fn load_priv(pem: &str) -> Result<RsaPrivateKey, String> {
    RsaPrivateKey::from_pkcs1_pem(pem.trim())
        .or_else(|_| rsa::pkcs8::DecodePrivateKey::from_pkcs8_pem(pem.trim()))
        .map_err(|e| format!("读取私钥失败(支持 PKCS#1/PKCS#8 PEM): {e}"))
}

// 混合容器: "SXRSA1"(6) + keylen(u16 BE) + encrypted_aes_key + SXAES 容器
const RSA_MAGIC: &[u8; 6] = b"SXRSA1";

fn rsa_hybrid_encrypt(data: &[u8], pub_pem: &str) -> Result<Vec<u8>, String> {
    let pub_key = load_pub(pub_pem)?;
    let mut aes_key_bytes = [0u8; 32]; OsRng.fill_bytes(&mut aes_key_bytes);
    let aes_key_hex = hex_string(&aes_key_bytes, false);
    let blob = aes_encrypt_inner(data, 0, "", &aes_key_hex)?;
    let enc_key = pub_key.encrypt(&mut OsRng, Pkcs1v15Encrypt, &aes_key_bytes)
        .map_err(|e| format!("RSA 加密 AES 密钥失败: {e}"))?;
    let mut out = Vec::with_capacity(blob.len() + enc_key.len() + 10);
    out.extend_from_slice(RSA_MAGIC);
    out.extend_from_slice(&(enc_key.len() as u16).to_be_bytes());
    out.extend_from_slice(&enc_key);
    out.extend_from_slice(&blob);
    Ok(out)
}

fn rsa_hybrid_decrypt(blob: &[u8], priv_pem: &str) -> Result<Vec<u8>, String> {
    if blob.len() < 10 || &blob[..6] != RSA_MAGIC { return Err("不是有效的 SXRSA 混合加密容器".into()); }
    let klen = u16::from_be_bytes([blob[6], blob[7]]) as usize;
    if blob.len() < 8 + klen { return Err("RSA 容器损坏".into()); }
    let priv_key = load_priv(priv_pem)?;
    let aes_key = priv_key.decrypt(Pkcs1v15Encrypt, &blob[8..8+klen])
        .map_err(|e| format!("RSA 解密 AES 密钥失败(私钥不匹配?): {e}"))?;
    aes_decrypt_inner(&blob[8+klen..], "", &hex_string(&aes_key, false))
}

#[tauri::command]
pub fn crypto_rsa_encrypt(text: String, pub_pem: String, hybrid: bool) -> Result<String, String> {
    let out = if hybrid {
        rsa_hybrid_encrypt(text.as_bytes(), &pub_pem)?
    } else {
        let key = load_pub(&pub_pem)?;
        key.encrypt(&mut OsRng, Pkcs1v15Encrypt, text.as_bytes())
            .map_err(|e| format!("RSA 加密失败(明文过长?): {e}"))?
    };
    Ok(B64.encode(out))
}

#[tauri::command]
pub fn crypto_rsa_decrypt(b64: String, priv_pem: String, hybrid: bool) -> Result<String, String> {
    let blob = B64.decode(b64.trim()).map_err(|e| format!("Base64 解码失败: {e}"))?;
    let plain = if hybrid {
        rsa_hybrid_decrypt(&blob, &priv_pem)?
    } else {
        load_priv(&priv_pem)?.decrypt(Pkcs1v15Encrypt, &blob)
            .map_err(|e| format!("RSA 解密失败: {e}"))?
    };
    String::from_utf8(plain).map_err(|_| "解密结果不是 UTF-8 文本（二进制内容请用文件模式）".into())
}

#[tauri::command]
pub fn crypto_rsa_encrypt_file(path: String, out_path: String, pub_pem: String) -> Result<u64, String> {
    let data = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    let blob = rsa_hybrid_encrypt(&data, &pub_pem)?;
    let n = blob.len() as u64;
    fs::write(&out_path, blob).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(n)
}

#[tauri::command]
pub fn crypto_rsa_decrypt_file(path: String, out_path: String, priv_pem: String) -> Result<u64, String> {
    let blob = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    let plain = rsa_hybrid_decrypt(&blob, &priv_pem)?;
    let n = plain.len() as u64;
    fs::write(&out_path, plain).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(n)
}
/// RSA 签名：PKCS#1 v1.5 + DigestInfo 前缀，返回 base64
#[tauri::command]
pub fn crypto_rsa_sign(text: String, priv_pem: String, algo: String) -> Result<String, String> {
    let key = load_priv(&priv_pem)?;
    let sig = if algo == "sha512" {
        SigningKey::<Sha512>::new(key).sign(text.as_bytes())
    } else {
        SigningKey::<Sha256>::new(key).sign(text.as_bytes())
    };
    Ok(sig_b64(&sig))
}

#[tauri::command]
pub fn crypto_rsa_verify(text: String, pub_pem: String, sig_b64: String, algo: String) -> Result<bool, String> {
    let key = load_pub(&pub_pem)?;
    let sig = sig_from_b64(&sig_b64)?;
    let r = if algo == "sha512" {
        VerifyingKey::<Sha512>::new(key).verify(text.as_bytes(), &sig)
    } else {
        VerifyingKey::<Sha256>::new(key).verify(text.as_bytes(), &sig)
    };
    Ok(r.is_ok())
}

/// 文件签名：对文件摘要做 PKCS#1 v1.5 签名
#[tauri::command]
pub fn crypto_rsa_sign_file(path: String, priv_pem: String, algo: String) -> Result<String, String> {
    let h = crypto_hash_file(path)?;
    let key = load_priv(&priv_pem)?;
    let sig = (if algo == "sha512" {
        SigningKey::<Sha512>::new(key).sign_prehash(&hex_decode(&h.sha512)?)
    } else {
        SigningKey::<Sha256>::new(key).sign_prehash(&hex_decode(&h.sha256)?)
    }).map_err(|e| format!("签名失败: {e}"))?;
    Ok(sig_b64(&sig))
}

#[tauri::command]
pub fn crypto_rsa_verify_file(path: String, pub_pem: String, sig_b64: String, algo: String) -> Result<bool, String> {
    let h = crypto_hash_file(path)?;
    let digest = if algo == "sha512" { hex_decode(&h.sha512)? } else { hex_decode(&h.sha256)? };
    let key = load_pub(&pub_pem)?;
    let sig = sig_from_b64(&sig_b64)?;
    let r = if algo == "sha512" {
        VerifyingKey::<Sha512>::new(key).verify_prehash(&digest, &sig)
    } else {
        VerifyingKey::<Sha256>::new(key).verify_prehash(&digest, &sig)
    };
    Ok(r.is_ok())
}

fn sig_b64(sig: &RsaSig) -> String {
    B64.encode(Box::<[u8]>::from(sig.clone()))
}

fn sig_from_b64(b64: &str) -> Result<RsaSig, String> {
    let bytes = B64.decode(b64.trim()).map_err(|e| format!("签名 Base64 解码失败: {e}"))?;
    RsaSig::try_from(bytes.as_slice()).map_err(|e| format!("签名数据无效: {e}"))
}
