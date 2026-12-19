import copy from "copy-to-clipboard"
import { useState } from "react"
import Card from "react-bootstrap/Card"
import OverlayTrigger from "react-bootstrap/OverlayTrigger"
import Tooltip from "react-bootstrap/Tooltip"
import Lottie from "react-lottie"
import { QRCode } from "react-qrcode-logo"

import animationData from "./success-animation.json"
import { useLnInvoicePaymentStatusSubscription } from "../lib/graphql/generated"

export default function Invoice({
  paymentRequest,
  onPaymentSuccess,
}: {
  paymentRequest: string
  onPaymentSuccess?: () => void
}) {
  const [showCopied, setShowCopied] = useState(false)

  const { loading, data, error } = useLnInvoicePaymentStatusSubscription({
    variables: {
      input: { paymentRequest },
    },
    onSubscriptionData: ({ subscriptionData }) => {
      if (subscriptionData?.data?.lnInvoicePaymentStatus?.status === "PAID") {
        onPaymentSuccess && onPaymentSuccess()
      }
    },
  })

  const copyInvoice = () => {
    copy(paymentRequest)
    setShowCopied(true)
    setTimeout(() => {
      setShowCopied(false)
    }, 3000)
  }

  if (error) {
    console.error(error)
    return <div className="error">{error.message}</div>
  }

  // The API answers a new subscription with the invoice's current status, so
  // "PENDING" arrives almost at once: keep showing the QR code until the
  // invoice is paid or has expired.
  const lnStatus = data?.lnInvoicePaymentStatus
  if (lnStatus && lnStatus.errors.length > 0) {
    console.error(lnStatus.errors)
    return <div className="error">{lnStatus.errors[0].message}</div>
  }

  if (lnStatus?.status === "PAID") {
    return (
      <div>
        <Lottie
          options={{ animationData: animationData, loop: false }}
          height="150"
          width="150"
        ></Lottie>
      </div>
    )
  }

  if (lnStatus?.status === "EXPIRED") {
    return <div className="warning expired-invoice">Invoice Expired...</div>
  }

  if (loading || lnStatus?.status === "PENDING") {
    return (
      <Card.Body className="qr-code-container">
        <small>Scan using a Lightning-supported wallet</small>

        <OverlayTrigger
          show={showCopied}
          placement="top"
          overlay={<Tooltip id="copy">Copied!</Tooltip>}
        >
          <div onClick={copyInvoice}>
            <QRCode
              value={`${paymentRequest}`}
              size={320}
              logoImage="/flash-qr-logo.png"
              logoWidth={100}
            />
          </div>
        </OverlayTrigger>
        <p>
          Click on the QR code to copy <br /> or{" "}
          <a href={`lightning:${paymentRequest}`}>Open with wallet</a>
        </p>
        <p>Waiting for payment confirmation...</p>
      </Card.Body>
    )
  }

  return <div className="error">Something went wrong</div>
}
