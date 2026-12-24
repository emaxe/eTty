// This function is serialized by the isolated measurement harness into its own renderer.
function markerProbe(pid, marker, command) {
  if (command.includes(marker)) throw Error('echo-ambiguous-probe')
  let tail = '', found = false, duplicate = false
  return {
    accept(source, chunk) {
      if (source !== pid) return false
      const text = tail + chunk
      const hits = text.split(marker).length - 1
      if (hits) {
        duplicate ||= found || hits > 1
        found = true
        tail = text.slice(text.lastIndexOf(marker) + marker.length).slice(-(marker.length - 1))
      } else tail = text.slice(-(marker.length - 1))
      return found
    },
    get found() { return found },
    get duplicate() { return duplicate }
  }
}
module.exports = { markerProbe }
