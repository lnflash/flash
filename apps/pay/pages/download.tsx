import { QRCode } from "react-qrcode-logo"
import Image from "react-bootstrap/Image"
import Container from "react-bootstrap/Container"
import Row from "react-bootstrap/Row"
import Col from "react-bootstrap/Col"

import { getOS, playStoreLink, appStoreLink } from "../lib/download"

function DownloadApp() {
  const os = getOS()

  if (os === "android") {
    window.location.replace(playStoreLink)
  } else if (os === "ios") {
    window.location.replace(appStoreLink)
  }

  return (
    <Container>
      <br />
      <h3>Download the Flash Wallet</h3>
      <br />
      <Row>
        <Col>
          <a href={appStoreLink}>
            <Image src="/apple-app-store.png" rounded />
          </a>
          <br />
          <br />
        </Col>
        <Col>
          <a href={playStoreLink}>
            <Image src="/google-play-badge.png" rounded />
          </a>
        </Col>
      </Row>
      <Row>
        <Col>
          <QRCode value={appStoreLink} size={200} />
        </Col>
        <Col>
          <QRCode value={playStoreLink} size={200} />
        </Col>
      </Row>
    </Container>
  )
}

export default DownloadApp
