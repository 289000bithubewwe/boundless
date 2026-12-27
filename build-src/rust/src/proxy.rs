//! HTTPS-only streaming proxy built on Windows WinHTTP (no TLS crates).
#![allow(non_snake_case)]

use crate::win::{
    wide, FormatMessageW, GetLastError, GetModuleHandleW, LPCWSTR,
};
use std::ffi::c_void;
use std::ptr;

type HINTERNET = *mut c_void;

const WINHTTP_ACCESS_TYPE_DEFAULT_PROXY: u32 = 0;
const WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
const WINHTTP_ACCESS_TYPE_NAMED_PROXY: u32 = 3;
const WINHTTP_FLAG_SECURE: u32 = 0x00800000;

const WINHTTP_QUERY_STATUS_CODE: u32 = 19;
const WINHTTP_QUERY_CONTENT_TYPE: u32 = 1;
const WINHTTP_QUERY_FLAG_NUMBER: u32 = 0x20000000;
const WINHTTP_ADDREQ_FLAG_ADD: u32 = 0x20000000;
const WINHTTP_ADDREQ_FLAG_REPLACE: u32 = 0x80000000;

#[link(name = "winhttp")]
extern "system" {
    fn WinHttpOpen(
        pszAgentW: LPCWSTR,
        dwAccessType: u32,
        pszProxyW: LPCWSTR,
        pszProxyBypassW: LPCWSTR,
        dwFlags: u32,
    ) -> HINTERNET;
    fn WinHttpConnect(hSession: HINTERNET, pswzServerName: LPCWSTR, nServerPort: u16, dwReserved: u32) -> HINTERNET;
    fn WinHttpOpenRequest(
        hConnect: HINTERNET,
        pwszVerb: LPCWSTR,
        pwszObjectName: LPCWSTR,
        pwszVersion: LPCWSTR,
        pwszReferrer: LPCWSTR,
        ppwszAcceptTypes: *const LPCWSTR,
        dwFlags: u32,
    ) -> HINTERNET;
    fn WinHttpAddRequestHeaders(
        hRequest: HINTERNET,
        lpszHeaders: LPCWSTR,
        dwHeadersLength: u32,
        dwModifiers: u32,
    ) -> i32;
    fn WinHttpSendRequest(
        hRequest: HINTERNET,
        lpszHeaders: LPCWSTR,
        dwHeadersLength: u32,
        lpOptional: *const c_void,
        dwOptionalLength: u32,
        dwTotalLength: u32,
        dwContext: usize,
    ) -> i32;
    fn WinHttpReceiveResponse(hRequest: HINTERNET, lpReserved: *mut c_void) -> i32;
    fn WinHttpQueryHeaders(
        hRequest: HINTERNET,
        dwInfoLevel: u32,
        pwszName: LPCWSTR,
        lpBuffer: *mut c_void,
        lpdwBufferLength: *mut u32,
        lpdwIndex: *mut u32,
    ) -> i32;
    fn WinHttpQueryDataAvailable(hRequest: HINTERNET, lpdwNumberOfBytesAvailable: *mut u32) -> i32;
    fn WinHttpReadData(
        hRequest: HINTERNET,
        lpBuffer: *mut c_void,
        dwNumberOfBytesToRead: u32,
        lpdwNumberOfBytesRead: *mut u32,
    ) -> i32;
    fn WinHttpCloseHandle(hInternet: HINTERNET) -> i32;
    fn WinHttpSetTimeouts(
        hInternet: HINTERNET,
        nResolveTimeout: i32,
        nConnectTimeout: i32,
        nSendTimeout: i32,
        nReceiveTimeout: i32,
    ) -> i32;
}

#[link(name = "advapi32")]
extern "system" {
    fn RegGetValueW(
        hkey: isize,
        lpSubKey: LPCWSTR,
        lpValue: LPCWSTR,
        dwFlags: u32,
        pdwType: *mut u32,
        pvData: *mut c_void,
        pcbData: *mut u32,
    ) -> i32;
}

const HKEY_CURRENT_USER: isize = 0x80000001u32 as i32 as isize;
const RRF_RT_REG_SZ: u32 = 0x00000002;
const RRF_RT_REG_DWORD: u32 = 0x00000004;
const ERROR_WINHTTP_TIMEOUT: u32 = 12002;
const ERROR_WINHTTP_SECURE_FAILURE: u32 = 12175;
const ERROR_WINHTTP_NAME_NOT_RESOLVED: u32 = 12007;
const ERROR_WINHTTP_CANNOT_CONNECT: u32 = 12029;
const ERROR_WINHTTP_CONNECTION_ERROR: u32 = 12030;
const ERROR_WINHTTP_OPERATION_CANCELLED: u32 = 12017;
const ERROR_WINHTTP_CLIENT_AUTH_CERT_NEEDED: u32 = 12044;

#[derive(Debug)]
pub enum ProxyError {
    Timeout,
    Connect(String),
    Other(String),
}

pub fn error_message(code: u32) -> String {
    unsafe {
        let mut buf = vec![0u16; 1024];
        let module = GetModuleHandleW(wide("winhttp.dll").as_ptr());
        let flags = 0x00000800u32 | 0x00001000u32 | 0x00000200u32; // FROM_HMODULE | FROM_SYSTEM | IGNORE_INSERTS
        let n = FormatMessageW(
            flags,
            if module.is_null() { ptr::null() } else { module as *const c_void },
            code,
            0,
            buf.as_mut_ptr(),
            buf.len() as u32,
            ptr::null_mut(),
        );
        if n > 0 {
            let mut s = String::from_utf16_lossy(&buf[..n as usize]);
            while s.ends_with('\n') || s.ends_with('\r') || s.ends_with(' ') || s.ends_with('.') {
                s.pop();
            }
            if !s.is_empty() {
                return s;
            }
        }
    }
    format!("WinHTTP 错误 {}", code)
}

/// Reads WinINET per-user proxy settings (same source .NET Framework uses).
fn system_proxy_string() -> Option<String> {
    unsafe {
        let sub = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
        let val = wide("ProxyEnable");
        let mut enable: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let rc = RegGetValueW(
            HKEY_CURRENT_USER,
            sub.as_ptr(),
            val.as_ptr(),
            RRF_RT_REG_DWORD,
            ptr::null_mut(),
            &mut enable as *mut u32 as *mut c_void,
            &mut size,
        );
        if rc != 0 || enable == 0 {
            return None;
        }
        let val = wide("ProxyServer");
        let mut buf = vec![0u16; 1024];
        let mut size = (buf.len() * 2) as u32;
        let rc = RegGetValueW(
            HKEY_CURRENT_USER,
            sub.as_ptr(),
            val.as_ptr(),
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            buf.as_mut_ptr() as *mut c_void,
            &mut size,
        );
        if rc != 0 {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let mut s = String::from_utf16_lossy(&buf[..end]);
        s = s.trim().to_string();
        if s.is_empty() {
            return None;
        }
        // Normalise common shapes to WinHTTP's "host:port" / per-protocol form.
        if s.contains('=') {
            // e.g. "http=127.0.0.1:7892;https=127.0.0.1:7892;ftp=..." — strip schemes if any.
            let parts: Vec<String> = s
                .split(';')
                .filter(|p| !p.trim().is_empty())
                .map(|p| {
                    let p = p.trim();
                    if let Some(eq) = p.find('=') {
                        let (a, b) = p.split_at(eq);
                        let b = &b[1..];
                        let b = b.strip_prefix("http://").or_else(|| b.strip_prefix("https://")).unwrap_or(b);
                        format!("{}={}", a, b)
                    } else {
                        p.to_string()
                    }
                })
                .collect();
            s = parts.join(";");
        } else {
            s = s
                .strip_prefix("http://")
                .or_else(|| s.strip_prefix("https://"))
                .unwrap_or(&s)
                .to_string();
        }
        Some(s)
    }
}

struct Session {
    handle: HINTERNET,
}

impl Drop for Session {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                WinHttpCloseHandle(self.handle);
            }
        }
    }
}

fn open_session() -> Option<Session> {
    let agent = wide("boundlss/1.2.0");
    unsafe {
        // Prefer the user's explicit WinINET proxy when enabled; otherwise ask WinHTTP for auto-proxy.
        let handle = if let Some(proxy) = system_proxy_string() {
            let p = wide(&proxy);
            let h = WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_NAMED_PROXY, p.as_ptr(), ptr::null(), 0);
            if !h.is_null() {
                h
            } else {
                WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, ptr::null(), ptr::null(), 0)
            }
        } else {
            let h = WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, ptr::null(), ptr::null(), 0);
            if !h.is_null() {
                h
            } else {
                WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, ptr::null(), ptr::null(), 0)
            }
        };
        if handle.is_null() {
            return None;
        }
        WinHttpSetTimeouts(handle, 30_000, 30_000, 30_000, 30_000);
        Some(Session { handle })
    }
}

pub struct UrlParts {
    pub host: String,
    pub port: u16,
    pub path: String,
}

pub fn parse_https_url(raw: &str) -> Result<UrlParts, String> {
    let s = raw.trim();
    let prefix = s.as_bytes();
    if prefix.len() < 8 || !prefix[..8].eq_ignore_ascii_case(b"https://") {
        return Err("not https".to_string());
    }
    let rest = &s[8..];
    let (authority, path_part) = match rest.find(|c| c == '/' || c == '?' || c == '#') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err("missing host".to_string());
    }
    // strip userinfo
    let authority = match authority.rfind('@') {
        Some(i) => &authority[i + 1..],
        None => authority,
    };
    let (host, port) = if authority.starts_with('[') {
        // IPv6 literal
        let end = authority.find(']').ok_or_else(|| "bad ipv6 host".to_string())?;
        let host = authority[1..end].to_string();
        let after = &authority[end + 1..];
        let port = if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>().map_err(|_| "bad port".to_string())?
        } else if after.is_empty() {
            443
        } else {
            return Err("bad authority".to_string());
        };
        (host, port)
    } else if let Some(colon) = authority.rfind(':') {
        let host = &authority[..colon];
        let port_s = &authority[colon + 1..];
        if port_s.is_empty() {
            return Err("bad port".to_string());
        }
        let port = port_s.parse::<u16>().map_err(|_| "bad port".to_string())?;
        (host.to_string(), port)
    } else {
        (authority.to_string(), 443)
    };
    if host.is_empty() {
        return Err("missing host".to_string());
    }
    // strip fragment, keep path+query
    let mut path = String::new();
    if path_part.is_empty() {
        path.push('/');
    } else {
        let no_frag = match path_part.find('#') {
            Some(i) => &path_part[..i],
            None => path_part,
        };
        if no_frag.is_empty() {
            path.push('/');
        } else if no_frag.starts_with('?') {
            path.push('/');
            path.push_str(no_frag);
        } else {
            path.push_str(no_frag);
        }
    }
    Ok(UrlParts { host, port, path })
}

pub struct UpstreamRequest<'a> {
    pub method: &'a str,
    pub url: &'a UrlParts,
    pub body: &'a [u8],
    pub authorization: Option<&'a str>,
    pub accept: Option<&'a str>,
    pub referer: Option<&'a str>,
    pub x_title: Option<&'a str>,
    pub content_type: Option<&'a str>,
}

fn set_error_msg(prefix: &str, code: u32) -> ProxyError {
    let msg = error_message(code);
    if matches!(
        code,
        ERROR_WINHTTP_SECURE_FAILURE
            | ERROR_WINHTTP_NAME_NOT_RESOLVED
            | ERROR_WINHTTP_CANNOT_CONNECT
            | ERROR_WINHTTP_CONNECTION_ERROR
            | ERROR_WINHTTP_CLIENT_AUTH_CERT_NEEDED
    ) || code == 12000
    {
        ProxyError::Connect(format!("{}{}", prefix, msg))
    } else {
        ProxyError::Other(format!("{}{}", prefix, msg))
    }
}

/// Streams the upstream response. Returns Ok when the stream finished normally.
pub fn forward<FH, FD>(
    req: &UpstreamRequest,
    mut on_head: FH,
    mut on_data: FD,
) -> Result<(), ProxyError>
where
    FH: FnMut(u32, &str) -> std::io::Result<()>,
    FD: FnMut(&[u8]) -> std::io::Result<()>,
{
    let session = open_session().ok_or_else(|| {
        ProxyError::Connect("无法连接上游接口：WinHTTP 初始化失败".to_string())
    })?;
    unsafe {
        let host_w = wide(&req.url.host);
        let connect = WinHttpConnect(session.handle, host_w.as_ptr(), req.url.port, 0);
        if connect.is_null() {
            let code = GetLastError();
            return Err(set_error_msg("无法连接上游接口：", code));
        }
        let result = (|| -> Result<(), ProxyError> {
            let verb_w = wide(req.method);
            let path_w = wide(&req.url.path);
            let version = wide("HTTP/1.1");
            let request = WinHttpOpenRequest(
                connect,
                verb_w.as_ptr(),
                path_w.as_ptr(),
                version.as_ptr(),
                ptr::null(),
                ptr::null(),
                WINHTTP_FLAG_SECURE,
            );
            if request.is_null() {
                let code = GetLastError();
                return Err(set_error_msg("无法连接上游接口：", code));
            }
            struct ReqGuard(HINTERNET);
            impl Drop for ReqGuard {
                fn drop(&mut self) {
                    if !self.0.is_null() {
                        unsafe { WinHttpCloseHandle(self.0) };
                    }
                }
            }
            let _guard = ReqGuard(request);
            WinHttpSetTimeouts(request, 30_000, 30_000, 30_000, 30_000);

            // Build forwarded headers (same allow-list as the C# HttpClient proxy).
            let mut headers = String::new();
            if let Some(v) = req.authorization {
                headers.push_str(&format!("Authorization: {v}\r\n"));
            }
            if let Some(v) = req.accept {
                headers.push_str(&format!("Accept: {v}\r\n"));
            }
            if let Some(v) = req.referer {
                headers.push_str(&format!("HTTP-Referer: {v}\r\n"));
            }
            if let Some(v) = req.x_title {
                headers.push_str(&format!("X-Title: {v}\r\n"));
            }
            if req.method == "POST" {
                if let Some(v) = req.content_type {
                    headers.push_str(&format!("Content-Type: {v}\r\n"));
                }
                headers.push_str(&format!("Content-Length: {}\r\n", req.body.len()));
            }
            if !headers.is_empty() {
                let hw = wide(&headers);
                // WinHttpAddRequestHeaders takes length excluding NUL; -1 also allowed
                let len = (hw.len() - 1) as u32;
                if WinHttpAddRequestHeaders(
                    request,
                    hw.as_ptr(),
                    len,
                    WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
                ) == 0
                {
                    let code = GetLastError();
                    // Retry with HTTP-Referer mapped to Referer (some WinHTTP builds validate it).
                    if req.referer.is_some() {
                        let alt = headers.replace("HTTP-Referer:", "Referer:");
                        let alt_w = wide(&alt);
                        let _ = WinHttpAddRequestHeaders(
                            request,
                            alt_w.as_ptr(),
                            (alt_w.len() - 1) as u32,
                            WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
                        );
                    } else {
                        return Err(set_error_msg("无法连接上游接口：", code));
                    }
                }
            }

            let (body_ptr, body_len) = if req.method == "POST" && !req.body.is_empty() {
                (req.body.as_ptr() as *const c_void, req.body.len() as u32)
            } else {
                (ptr::null(), 0u32)
            };
            if WinHttpSendRequest(request, ptr::null(), 0, body_ptr, body_len, body_len, 0) == 0 {
                let code = GetLastError();
                if code == ERROR_WINHTTP_TIMEOUT {
                    return Err(ProxyError::Timeout);
                }
                if code == ERROR_WINHTTP_OPERATION_CANCELLED {
                    return Err(ProxyError::Other("cancelled".to_string()));
                }
                return Err(set_error_msg("无法连接上游接口：", code));
            }
            if WinHttpReceiveResponse(request, ptr::null_mut()) == 0 {
                let code = GetLastError();
                if code == ERROR_WINHTTP_TIMEOUT {
                    return Err(ProxyError::Timeout);
                }
                if code == ERROR_WINHTTP_OPERATION_CANCELLED {
                    return Err(ProxyError::Other("cancelled".to_string()));
                }
                return Err(set_error_msg("无法连接上游接口：", code));
            }

            let mut status: u32 = 0;
            let mut status_len: u32 = std::mem::size_of::<u32>() as u32;
            if WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                ptr::null(),
                &mut status as *mut u32 as *mut c_void,
                &mut status_len,
                ptr::null_mut(),
            ) == 0
            {
                let code = GetLastError();
                return Err(set_error_msg("上游接口请求失败：", code));
            }

            let mut content_type = String::new();
            let mut ct_len: u32 = 0;
            WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_CONTENT_TYPE,
                ptr::null(),
                ptr::null_mut(),
                &mut ct_len,
                ptr::null_mut(),
            );
            if ct_len > 0 {
                let mut buf = vec![0u16; (ct_len as usize) / 2 + 2];
                let mut len = (buf.len() * 2) as u32;
                if WinHttpQueryHeaders(
                    request,
                    WINHTTP_QUERY_CONTENT_TYPE,
                    ptr::null(),
                    buf.as_mut_ptr() as *mut c_void,
                    &mut len,
                    ptr::null_mut(),
                ) != 0
                {
                    let chars = (len as usize / 2).min(buf.len());
                    let end = buf[..chars].iter().position(|&c| c == 0).unwrap_or(chars);
                    content_type = String::from_utf16_lossy(&buf[..end]);
                }
            }
            if content_type.is_empty() {
                content_type = "application/json; charset=utf-8".to_string();
            }

            if on_head(status, &content_type).is_err() {
                return Err(ProxyError::Other("client closed".to_string()));
            }
            if status == 204 || status == 304 {
                return Ok(());
            }

            let mut buf = vec![0u8; 8192];
            loop {
                let mut available: u32 = 0;
                if WinHttpQueryDataAvailable(request, &mut available) == 0 {
                    let code = GetLastError();
                    if code == ERROR_WINHTTP_TIMEOUT {
                        return Err(ProxyError::Timeout);
                    }
                    if code == ERROR_WINHTTP_OPERATION_CANCELLED {
                        return Ok(());
                    }
                    return Err(set_error_msg("上游接口请求失败：", code));
                }
                if available == 0 {
                    break;
                }
                let want = available.min(buf.len() as u32);
                let mut read: u32 = 0;
                if WinHttpReadData(request, buf.as_mut_ptr() as *mut c_void, want, &mut read) == 0 {
                    let code = GetLastError();
                    if code == ERROR_WINHTTP_OPERATION_CANCELLED {
                        return Ok(());
                    }
                    return Err(set_error_msg("上游接口请求失败：", code));
                }
                if read == 0 {
                    break;
                }
                if on_data(&buf[..read as usize]).is_err() {
                    return Ok(());
                }
            }
            Ok(())
        })();
        WinHttpCloseHandle(connect);
        result
    }
}