package ai.learnharness.android.lan;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Handler;
import android.os.Looper;

import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Manages mDNS/NSD registration and discovery for _learnharness._tcp. and listens to
 * ConnectivityManager.NetworkCallback to re-register/re-discover on Wi-Fi/hotspot/IP changes.
 */
public final class LanNsdManager {
    public static final String SERVICE_TYPE = "_learnharness._tcp.";

    public static final class DiscoveredPeer {
        public final String serviceName;
        public final String host;
        public final int port;
        public final String peerKeyId;

        public DiscoveredPeer(String serviceName, String host, int port, String peerKeyId) {
            this.serviceName = serviceName;
            this.host = host;
            this.port = port;
            this.peerKeyId = peerKeyId;
        }
    }

    public interface PeerListener {
        void onPeersChanged(Map<String, DiscoveredPeer> peers);
    }

    private final Context context;
    private final NsdManager nsdManager;
    private final ConnectivityManager connectivityManager;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Map<String, DiscoveredPeer> discoveredPeers = new ConcurrentHashMap<>();

    private PeerListener peerListener;
    private String registeredServiceName;
    private int registeredPort = -1;
    private String registeredPeerKeyId;
    private boolean running;

    private NsdManager.RegistrationListener registrationListener;
    private NsdManager.DiscoveryListener discoveryListener;
    private ConnectivityManager.NetworkCallback networkCallback;

    public LanNsdManager(Context context) {
        this.context = context.getApplicationContext();
        this.nsdManager = (NsdManager) this.context.getSystemService(Context.NSD_SERVICE);
        this.connectivityManager = (ConnectivityManager) this.context.getSystemService(Context.CONNECTIVITY_SERVICE);
    }

    public void setPeerListener(PeerListener listener) {
        this.peerListener = listener;
    }

    public Map<String, DiscoveredPeer> getDiscoveredPeers() {
        return Collections.unmodifiableMap(discoveredPeers);
    }

    public synchronized void start(String serviceName, int port, String peerKeyId) {
        this.registeredServiceName = serviceName;
        this.registeredPort = port;
        this.registeredPeerKeyId = peerKeyId;
        this.running = true;
        registerNetworkCallback();
        restartNsd();
    }

    public synchronized void stop() {
        this.running = false;
        unregisterNetworkCallback();
        stopNsdInternal();
        discoveredPeers.clear();
        notifyPeers();
    }

    private void restartNsd() {
        if (!running || nsdManager == null || registeredPort <= 0) {
            return;
        }
        stopNsdInternal();
        startRegistration();
        startDiscovery();
    }

    private void startRegistration() {
        NsdServiceInfo info = new NsdServiceInfo();
        info.setServiceName(registeredServiceName);
        info.setServiceType(SERVICE_TYPE);
        info.setPort(registeredPort);
        if (registeredPeerKeyId != null && !registeredPeerKeyId.isEmpty()) {
            info.setAttribute("peerKeyId", registeredPeerKeyId);
        }

        registrationListener = new NsdManager.RegistrationListener() {
            @Override
            public void onServiceRegistered(NsdServiceInfo serviceInfo) {
                registeredServiceName = serviceInfo.getServiceName();
            }

            @Override
            public void onRegistrationFailed(NsdServiceInfo serviceInfo, int errorCode) {
            }

            @Override
            public void onServiceUnregistered(NsdServiceInfo serviceInfo) {
            }

            @Override
            public void onUnregistrationFailed(NsdServiceInfo serviceInfo, int errorCode) {
            }
        };
        try {
            nsdManager.registerService(info, NsdManager.PROTOCOL_DNS_SD, registrationListener);
        } catch (Throwable ignored) {
        }
    }

    private void startDiscovery() {
        discoveryListener = new NsdManager.DiscoveryListener() {
            @Override
            public void onDiscoveryStarted(String regType) {
            }

            @Override
            public void onServiceFound(NsdServiceInfo serviceInfo) {
                if (!SERVICE_TYPE.equals(serviceInfo.getServiceType())) {
                    return;
                }
                if (registeredServiceName != null && registeredServiceName.equals(serviceInfo.getServiceName())) {
                    return;
                }
                try {
                    nsdManager.resolveService(serviceInfo, new NsdManager.ResolveListener() {
                        @Override
                        public void onResolveFailed(NsdServiceInfo failedInfo, int errorCode) {
                        }

                        @Override
                        public void onServiceResolved(NsdServiceInfo resolved) {
                            InetAddress hostAddr = resolved.getHost();
                            if (hostAddr == null) {
                                return;
                            }
                            String host = hostAddr.getHostAddress();
                            int port = resolved.getPort();
                            byte[] keyBytes = resolved.getAttributes().get("peerKeyId");
                            String keyId = keyBytes != null ? new String(keyBytes, StandardCharsets.UTF_8) : "";
                            discoveredPeers.put(resolved.getServiceName(),
                                    new DiscoveredPeer(resolved.getServiceName(), host, port, keyId));
                            notifyPeers();
                        }
                    });
                } catch (Throwable ignored) {
                }
            }

            @Override
            public void onServiceLost(NsdServiceInfo serviceInfo) {
                if (discoveredPeers.remove(serviceInfo.getServiceName()) != null) {
                    notifyPeers();
                }
            }

            @Override
            public void onDiscoveryStopped(String serviceType) {
            }

            @Override
            public void onStartDiscoveryFailed(String serviceType, int errorCode) {
            }

            @Override
            public void onStopDiscoveryFailed(String serviceType, int errorCode) {
            }
        };
        try {
            nsdManager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discoveryListener);
        } catch (Throwable ignored) {
        }
    }

    private void stopNsdInternal() {
        if (nsdManager == null) {
            return;
        }
        if (registrationListener != null) {
            try {
                nsdManager.unregisterService(registrationListener);
            } catch (Throwable ignored) {
            }
            registrationListener = null;
        }
        if (discoveryListener != null) {
            try {
                nsdManager.stopServiceDiscovery(discoveryListener);
            } catch (Throwable ignored) {
            }
            discoveryListener = null;
        }
    }

    private void registerNetworkCallback() {
        if (connectivityManager == null || networkCallback != null) {
            return;
        }
        NetworkRequest request = new NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .build();
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                scheduleRestart();
            }

            @Override
            public void onLost(Network network) {
                scheduleRestart();
            }

            @Override
            public void onLinkPropertiesChanged(Network network, LinkProperties linkProperties) {
                scheduleRestart();
            }
        };
        try {
            connectivityManager.registerNetworkCallback(request, networkCallback);
        } catch (Throwable ignored) {
        }
    }

    private void unregisterNetworkCallback() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Throwable ignored) {
            }
            networkCallback = null;
        }
    }

    private void scheduleRestart() {
        mainHandler.removeCallbacks(restartRunnable);
        mainHandler.postDelayed(restartRunnable, 500L);
    }

    private final Runnable restartRunnable = () -> {
        synchronized (LanNsdManager.this) {
            if (running) {
                restartNsd();
            }
        }
    };

    private void notifyPeers() {
        PeerListener listener = this.peerListener;
        if (listener != null) {
            listener.onPeersChanged(getDiscoveredPeers());
        }
    }
}
