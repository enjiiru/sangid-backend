// Membuat pasangan kunci Ed25519 untuk token entitlement SangID.
// Jalankan: npm run gen:entitlement-key
// Simpan ENTITLEMENT_PRIVATE_KEY sebagai secret Worker (wrangler secret put).
// ENTITLEMENT_PUBLIC_KEY boleh disebar ke aplikasi untuk verifikasi offline.
// © SangKarya
const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const priv = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
console.log("ENTITLEMENT_PRIVATE_KEY=" + b64url(priv));
console.log("ENTITLEMENT_PUBLIC_KEY=" + b64url(pub));
console.log("\nJangan commit kunci privat. Simpan lewat: wrangler secret put ENTITLEMENT_PRIVATE_KEY");
