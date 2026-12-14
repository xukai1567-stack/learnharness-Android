package ai.learnharness.android.lan;

import java.net.Socket;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;

import javax.net.ssl.KeyManager;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509ExtendedKeyManager;
import javax.net.ssl.X509TrustManager;

/**
 * Builds TLS 1.3 mutual-authentication SSLContext with strict peerKeyId fingerprint pinning.
 * Unpaired peers are only permitted through the TLS handshake when an active one-time pairing
 * invite exists; the application layer must still validate and consume the pairing token.
 */
public final class LanTlsContext {
    public static final String TLS_PROTOCOL = "TLSv1.3";
    private static final String KEY_ALIAS = "learnharness-lan";

    public interface PeerTrustPolicy {
        boolean isPaired(String peerKeyId);
        boolean isPairingWindowOpen();
    }

    private final SSLContext sslContext;

    public LanTlsContext(PrivateKey privateKey, X509Certificate[] chain, PeerTrustPolicy trustPolicy)
            throws Exception {
        if (privateKey == null || chain == null || chain.length == 0 || trustPolicy == null) {
            throw new IllegalArgumentException("Invalid TLS context arguments");
        }
        KeyManager[] km = new KeyManager[]{new SingleKeyManager(privateKey, chain)};
        TrustManager[] tm = new TrustManager[]{new PinnedPeerTrustManager(trustPolicy)};
        this.sslContext = SSLContext.getInstance(TLS_PROTOCOL);
        this.sslContext.init(km, tm, null);
    }

    public SSLContext getSslContext() {
        return sslContext;
    }

    public SSLServerSocket createServerSocket(int port) throws Exception {
        SSLServerSocket server = (SSLServerSocket) sslContext.getServerSocketFactory().createServerSocket(port);
        server.setEnabledProtocols(new String[]{TLS_PROTOCOL});
        server.setNeedClientAuth(true);
        return server;
    }

    public SSLSocket createClientSocket(String host, int port, int timeoutMs) throws Exception {
        SSLSocket socket = (SSLSocket) sslContext.getSocketFactory().createSocket();
        socket.connect(new java.net.InetSocketAddress(host, port), timeoutMs);
        socket.setSoTimeout(timeoutMs);
        socket.setEnabledProtocols(new String[]{TLS_PROTOCOL});
        SSLParameters params = socket.getSSLParameters();
        params.setNeedClientAuth(true);
        socket.setSSLParameters(params);
        socket.startHandshake();
        return socket;
    }

    private static final class SingleKeyManager extends X509ExtendedKeyManager {
        private final PrivateKey privateKey;
        private final X509Certificate[] chain;

        SingleKeyManager(PrivateKey privateKey, X509Certificate[] chain) {
            this.privateKey = privateKey;
            this.chain = chain.clone();
        }

        @Override
        public String[] getClientAliases(String keyType, Principal[] issuers) {
            return new String[]{KEY_ALIAS};
        }

        @Override
        public String chooseClientAlias(String[] keyType, Principal[] issuers, Socket socket) {
            return KEY_ALIAS;
        }

        @Override
        public String[] getServerAliases(String keyType, Principal[] issuers) {
            return new String[]{KEY_ALIAS};
        }

        @Override
        public String chooseServerAlias(String keyType, Principal[] issuers, Socket socket) {
            return KEY_ALIAS;
        }

        @Override
        public String chooseEngineClientAlias(String[] keyType, Principal[] issuers, SSLEngine engine) {
            return KEY_ALIAS;
        }

        @Override
        public String chooseEngineServerAlias(String keyType, Principal[] issuers, SSLEngine engine) {
            return KEY_ALIAS;
        }

        @Override
        public X509Certificate[] getCertificateChain(String alias) {
            return KEY_ALIAS.equals(alias) ? chain.clone() : null;
        }

        @Override
        public PrivateKey getPrivateKey(String alias) {
            return KEY_ALIAS.equals(alias) ? privateKey : null;
        }
    }

    private static final class PinnedPeerTrustManager implements X509TrustManager {
        private final PeerTrustPolicy policy;

        PinnedPeerTrustManager(PeerTrustPolicy policy) {
            this.policy = policy;
        }

        @Override
        public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            verifyPeerChain(chain);
        }

        @Override
        public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            verifyPeerChain(chain);
        }

        @Override
        public X509Certificate[] getAcceptedIssuers() {
            return new X509Certificate[0];
        }

        private void verifyPeerChain(X509Certificate[] chain) throws CertificateException {
            if (chain == null || chain.length == 0 || chain[0] == null) {
                throw new CertificateException("Missing peer certificate");
            }
            String peerKeyId = LanIdentityManager.computePeerKeyId(chain[0].getPublicKey());
            if (policy.isPaired(peerKeyId)) {
                return;
            }
            if (policy.isPairingWindowOpen()) {
                return;
            }
            throw new CertificateException("Unpaired peer rejected: " + peerKeyId);
        }
    }
}
