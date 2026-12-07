'use strict';
// Garde réseau : le serveur ne contacte jamais une adresse interne (réseau privé, la machine
// elle-même, métadonnées de l'hébergeur), même au travers d'un nom de domaine qui y mène.
const dns = require('node:dns');
const net = require('node:net');
const https = require('node:https');

// Adresses réservées. Les adresses IPv4 écrites en IPv6 (« ::ffff:… ») sont jugées avec les règles IPv4.
const RESERVED_IPS = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) RESERVED_IPS.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) RESERVED_IPS.addSubnet(ip, bits, 'ipv6');

function privateIp(ip) {
  if (!net.isIP(ip)) return true;
  return RESERVED_IPS.check(ip, net.isIPv4(ip) ? 'ipv4' : 'ipv6');
}

// Adresse d'un service de notifications : un nom public en https, sans port ni identifiants
function publicEndpoint(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && !net.isIP(host) && host.includes('.') && !/(^|\.)(local|localhost|internal)$/i.test(host);
}

// Résolution des noms pour les connexions sortantes : refusée si l'une des adresses est interne.
// Vérifiée au moment même de la connexion : un nom qui changerait d'adresse entre-temps est bloqué.
function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const opts = typeof options === 'number' ? { family: options } : { ...options };
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => privateIp(a.address))) {
      const blocked = new Error(`Adresse non autorisée : ${hostname}`);
      blocked.code = 'EADDRBLOCKED';
      return callback(blocked);
    }
    if (opts.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

// Connexions des notifications push : gardées, et réutilisées d'un envoi à l'autre
const pushAgent = new https.Agent({ keepAlive: true, maxSockets: 32, lookup: safeLookup });

module.exports = { privateIp, publicEndpoint, safeLookup, pushAgent };
