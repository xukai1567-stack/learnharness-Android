package ai.learnharness.android.lan;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.math.BigInteger;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.Date;

import javax.security.auth.x500.X500Principal;

/**
 * Manages the device's non-exportable EC P-256 identity keypair and self-signed X.509 certificate
 * in Android Keystore, and exports the stable SHA-256 public key fingerprint (peerKeyId).
 */
public final class LanIdentityManager {
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "learnharness_lan_ec_p256_v2";
    private static final long CERT_VALIDITY_MS = 10L * 365L * 24L * 60L * 60L * 1000L;

    private PrivateKey privateKey;
    private X509Certificate certificate;
    private String peerKeyId;

    public LanIdentityManager() {
    }

    public LanIdentityManager(PrivateKey privateKey, X509Certificate certificate) {
        if (privateKey == null || certificate == null) {
            throw new IllegalArgumentException("privateKey and certificate must not be null");
        }
        this.privateKey = privateKey;
        this.certificate = certificate;
        this.peerKeyId = computePeerKeyId(certificate.getPublicKey());
    }

    public synchronized void ensureIdentity() throws Exception {
        if (privateKey != null && certificate != null && peerKeyId != null) {
            return;
        }
        KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
        ks.load(null);
        if (!ks.containsAlias(KEY_ALIAS)) {
            generateKeyPair();
            ks.load(null);
        }
        KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
        if (!(entry instanceof KeyStore.PrivateKeyEntry)) {
            ks.deleteEntry(KEY_ALIAS);
            generateKeyPair();
            ks.load(null);
            entry = ks.getEntry(KEY_ALIAS, null);
        }
        KeyStore.PrivateKeyEntry pkEntry = (KeyStore.PrivateKeyEntry) entry;
        Certificate cert = pkEntry.getCertificate();
        if (!(cert instanceof X509Certificate)) {
            throw new IllegalStateException("Expected X509Certificate for LAN identity");
        }
        this.privateKey = pkEntry.getPrivateKey();
        this.certificate = (X509Certificate) cert;
        this.peerKeyId = computePeerKeyId(this.certificate.getPublicKey());
    }

    private void generateKeyPair() throws Exception {
        Date now = new Date();
        Date notAfter = new Date(now.getTime() + CERT_VALIDITY_MS);
        KeyPairGenerator kpg = KeyPairGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(
                        KeyProperties.DIGEST_SHA256,
                        KeyProperties.DIGEST_SHA384,
                        KeyProperties.DIGEST_SHA512,
                        KeyProperties.DIGEST_NONE)
                .setCertificateSubject(new X500Principal("CN=LearnHarness-LAN"))
                .setCertificateSerialNumber(BigInteger.valueOf(now.getTime()))
                .setCertificateNotBefore(now)
                .setCertificateNotAfter(notAfter)
                .build();
        kpg.initialize(spec);
        kpg.generateKeyPair();
    }

    public synchronized PrivateKey getPrivateKey() throws Exception {
        ensureIdentity();
        return privateKey;
    }

    public synchronized X509Certificate getCertificate() throws Exception {
        ensureIdentity();
        return certificate;
    }

    public synchronized X509Certificate[] getCertificateChain() throws Exception {
        ensureIdentity();
        return new X509Certificate[]{certificate};
    }

    public synchronized String getPeerKeyId() throws Exception {
        ensureIdentity();
        return peerKeyId;
    }

    public static String computePeerKeyId(PublicKey publicKey) {
        if (publicKey == null) {
            throw new IllegalArgumentException("publicKey must not be null");
        }
        return computeSha256Hex(publicKey.getEncoded());
    }

    public static String computeSha256Hex(byte[] data) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(data);
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }
}
