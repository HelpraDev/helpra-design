window.Helpra = {
  Button({ variant = 'primary', size, ...props }) {
    const className = ['helpra-button', `helpra-button--${variant}`, size && `helpra-button--${size}`].filter(Boolean).join(' ');
    return window.React.createElement('button', { ...props, className });
  },
};
