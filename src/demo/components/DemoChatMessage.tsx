import React from 'react';
import type { DemoChatMessage as DemoChatMessageType } from '../types';
import { renderMarkdownToSafeHtml } from '../lib/markdown';

interface DemoChatMessageProps {
  message: DemoChatMessageType;
  /** 1-based position in the transcript; targeted by report citation clicks. */
  transcriptIndex?: number;
}

export const DemoChatMessage: React.FC<DemoChatMessageProps> = ({ message, transcriptIndex }) => {
  const isUser = message.role === 'user';
  const carePlan = message.carePlan;
  const isCarePlan = Boolean(carePlan);
  const isEmergencyCarePlan = isCarePlan && carePlan?.pathway === 'emergency_transfer';
  const isRedFlag = message.variant === 'red_flag' && !isCarePlan;
  const isRedirect = message.variant === 'warning';

  // Render markdown safely for standard assistant messages
  const renderedContent = React.useMemo(() => {
    if (isUser || isCarePlan) return null;
    return renderMarkdownToSafeHtml(message.content);
  }, [message.content, isUser, isCarePlan]);

  return (
    <div
      data-chat-msg-index={transcriptIndex}
      className={`demo-msg ${
        isUser ? 'demo-msg--user' : 'demo-msg--assistant'
      } ${isRedFlag ? 'demo-msg--red-flag' : ''} ${isRedirect ? 'demo-msg--redirect' : ''} ${
        isCarePlan ? 'demo-msg--care-plan' : ''
      } ${isEmergencyCarePlan ? 'demo-msg--care-plan-emergency' : ''}`}
    >
      <div className="demo-msg__bubble-container">
        <div className="demo-msg__header">
          <span className="demo-msg__sender">{isUser ? 'Patient' : 'Assistant'}</span>
          {carePlan && (
            <span
              className={`demo-msg__care-plan-status ${
                isEmergencyCarePlan ? 'demo-msg__care-plan-status--urgent' : ''
              }`}
            >
              {carePlan.isUpdated ? 'Updated Plan' : 'Clinician Approved'}
            </span>
          )}
          <span className="demo-msg__time">{message.timestamp}</span>
        </div>

        <div className="demo-msg__bubble">
          {isUser ? (
            <p className="demo-msg__text">{message.content}</p>
          ) : carePlan ? (
            <div className="demo-msg__care-plan">
              <div className="demo-msg__care-plan-top">
                <span className="demo-msg__care-plan-pathway">{carePlan.pathwayLabel}</span>
                <span className="demo-msg__care-plan-signer">{carePlan.clinicianName}</span>
              </div>

              <p className="demo-msg__care-plan-lead">{carePlan.headline}</p>
              <p className="demo-msg__care-plan-next">{carePlan.nextStep}</p>

              <div className="demo-msg__care-plan-section">
                <h4 className="demo-msg__care-plan-heading">How to prepare</h4>
                <ul className="demo-msg__care-plan-list">
                  {carePlan.howToPrepare.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              <div className="demo-msg__care-plan-section">
                <h4 className="demo-msg__care-plan-heading">What to bring</h4>
                <ul className="demo-msg__care-plan-list">
                  {carePlan.whatToBring.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              <div className="demo-msg__care-plan-section demo-msg__care-plan-section--safety">
                <h4 className="demo-msg__care-plan-heading">When to seek urgent help</h4>
                <ul className="demo-msg__care-plan-list">
                  {carePlan.safetyNetting.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              {carePlan.clinicianNote && (
                <div className="demo-msg__care-plan-section">
                  <h4 className="demo-msg__care-plan-heading">Note from your clinician</h4>
                  <p className="demo-msg__care-plan-note">{carePlan.clinicianNote}</p>
                </div>
              )}
            </div>
          ) : (
            <div
              className="demo-msg__prose"
              dangerouslySetInnerHTML={{ __html: renderedContent || '' }}
            />
          )}
        </div>

        {isRedFlag && (
          <div className="demo-msg__red-flag-callout">
            <span>Emergency safety rule triggered. Consultation halted for clinical escalation.</span>
          </div>
        )}

        {isRedirect && (
          <div className="demo-msg__redirect-callout">
            <span>{message.topicTag || 'Consultation Focus · Refocusing on active question'}</span>
          </div>
        )}
      </div>
    </div>
  );
};
