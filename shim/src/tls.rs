use std::io;
use std::path::Path;
use std::sync::Arc;

use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{ClientConfig, RootCertStore};

/// The link credentials from the cert dir, kept as raw bytes so a rotation is a byte comparison.
#[derive(Clone, PartialEq, Eq)]
pub struct CertSet {
    cert: Vec<u8>,
    key: Vec<u8>,
    ca: Vec<u8>,
}

impl CertSet {
    pub fn read(dir: &Path) -> io::Result<Self> {
        let read = |name: &str| {
            std::fs::read(dir.join(name))
                .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", dir.join(name).display())))
        };
        Ok(Self { cert: read("cert.pem")?, key: read("key.pem")?, ca: read("ca.pem")? })
    }

    /// TLS 1.3 only, ALPN `h2`, client cert from `cert.pem`/`key.pem`, server verified against every cert in `ca.pem`.
    pub fn client_config(&self) -> Result<Arc<ClientConfig>, String> {
        let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut self.cert.as_slice())
            .collect::<Result<_, _>>()
            .map_err(|e| format!("cert.pem: {e}"))?;
        if certs.is_empty() {
            return Err("cert.pem: no certificate".into());
        }
        let key: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut self.key.as_slice())
            .map_err(|e| format!("key.pem: {e}"))?
            .ok_or("key.pem: no private key")?;
        let mut roots = RootCertStore::empty();
        for ca in rustls_pemfile::certs(&mut self.ca.as_slice()) {
            roots.add(ca.map_err(|e| format!("ca.pem: {e}"))?).map_err(|e| format!("ca.pem: {e}"))?;
        }
        if roots.is_empty() {
            return Err("ca.pem: no certificate".into());
        }
        // ring: builds static on musl without cmake; this API offers no PQ key exchange.
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut cfg = ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| e.to_string())?
            .with_root_certificates(roots)
            .with_client_auth_cert(certs, key)
            .map_err(|e| format!("client cert: {e}"))?;
        cfg.alpn_protocols = vec![b"h2".to_vec()];
        Ok(Arc::new(cfg))
    }
}
