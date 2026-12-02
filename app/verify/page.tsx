import VerifyBox from "@/components/VerifyBox";
import keyInfo from "@/public/certificate-key.json";

export const metadata = { title: "Verify a certificate", description: "Check a contribution certificate’s signature and see the current review for its target." };

export default function Verify() {
  return (
    <main className="wrap prose" style={{ maxWidth: 820 }}>
      <h1>Verify a certificate</h1>
      <p>
        Left to Solve signs the values inside the <code>certificate</code> object with its Ed25519 key.
        Paste or upload the JSON to check its signature and see the current review for the result’s target.
        The review can change after a certificate is issued.
      </p>
      <VerifyBox />
      <h2>Check it yourself, without this site</h2>
      <p>Save the site’s <a href="/certificate-key.json">published key</a> (key <code>{keyInfo.keyId}</code>)
        separately as <code>certificate-key.json</code>. Save this example as <code>verify.mjs</code> and run
        it with Node 22 using <code>node verify.mjs certificate.json</code>. The example sorts the signed object’s
        keys at every level, keeps array order and writes compact JSON before checking the signature.</p>
      <pre>{`import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const { certificate, signature } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { publicKey } = JSON.parse(readFileSync("certificate-key.json", "utf8"));
const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const entries = Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key]));
  return "{" + entries.join(",") + "}";
}

const message = Buffer.from(canonical(certificate), "utf8");
if (!verify(null, message, key, Buffer.from(signature, "base64url"))) {
  throw new Error("Signature invalid");
}
const hex = createHash("sha256").update(message).digest("hex").slice(0, 16).toUpperCase();
console.log("Signature valid. Certificate", hex.match(/.{4}/g).join("-"));`}</pre>
      <p>The facts behind each certificate are public as well: the merged pull requests on GitHub and the Lean check that accepted them.</p>
    </main>
  );
}
